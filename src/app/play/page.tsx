/* eslint-disable @typescript-eslint/ban-ts-comment, @typescript-eslint/no-explicit-any, react-hooks/exhaustive-deps, no-console, @next/next/no-img-element */

'use client';

import Artplayer from 'artplayer';
import Hls from 'hls.js';
import {
  CircleAlert,
  Heart,
  PanelRightClose,
  PanelRightOpen,
} from 'lucide-react';
import { useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useEffect, useRef, useState } from 'react';

import {
  deleteFavorite,
  deletePlayRecord,
  generateStorageKey,
  getAllPlayRecords,
  isFavorited,
  saveFavorite,
  savePlayRecord,
  subscribeToDataUpdates,
} from '@/lib/db.client';
import { lockForVideo, unlockOrientation } from '@/lib/orientation';
import {
  formatSkip,
  inOutro,
  introSkipTarget,
  loadSkipConfig,
  loadSkipEnabled,
  saveSkipConfig,
  saveSkipEnabled,
  SKIP_PRESETS,
  SkipConfig,
} from '@/lib/skip-segments';
import { SearchResult } from '@/lib/types';
import {
  getImageFallbackUrl,
  getVideoResolutionFromM3u8,
  processImageUrl,
} from '@/lib/utils';

import EpisodeSelector from '@/components/EpisodeSelector';
import PageLayout from '@/components/PageLayout';
import Spinner from '@/components/Spinner';
import { GUTTER } from '@/components/ui';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { filterM3U8Ads } = require('@/lib/m3u8-adfilter');
import {
  headroom,
  pickFallback,
  pickSource,
  SourceTestResult,
  StallMonitor,
} from '@/lib/source-pick';

// 扩展 HTMLVideoElement 类型以支持 hls 属性
declare global {
  interface HTMLVideoElement {
    hls?: any;
  }
}

function PlayPageClient() {
  const router = useRouter();
  const searchParams = useSearchParams();

  // -----------------------------------------------------------------------------
  // 状态变量（State）
  // -----------------------------------------------------------------------------
  const [loading, setLoading] = useState(true);
  const [loadingStage, setLoadingStage] = useState<
    'searching' | 'preferring' | 'fetching' | 'ready'
  >('searching');
  const [loadingMessage, setLoadingMessage] = useState('正在搜索播放源...');
  const [error, setError] = useState<string | null>(null);
  const [detail, setDetail] = useState<SearchResult | null>(null);

  // 收藏状态
  const [favorited, setFavorited] = useState(false);

  // 去广告开关（从 localStorage 继承，默认 true）
  const [blockAdEnabled, setBlockAdEnabled] = useState<boolean>(() => {
    if (typeof window !== 'undefined') {
      const v = localStorage.getItem('enable_blockad');
      if (v !== null) return v === 'true';
    }
    return true;
  });
  const blockAdEnabledRef = useRef(blockAdEnabled);
  useEffect(() => {
    blockAdEnabledRef.current = blockAdEnabled;
  }, [blockAdEnabled]);

  // 自动跳过片头片尾（隐藏在播放器设置菜单里，默认关闭）
  const skipEnabledRef = useRef(false);
  const skipConfigRef = useRef<SkipConfig>({ intro: 0, outro: 0 });
  // 每集只自动跳一次片头 / 片尾，手动拖回去不再强制跳。
  // ready：本集已首次可播放（在此之前的 timeupdate 可能还是上一集的进度，不判断片尾）
  const skipStateRef = useRef({ ready: false, outroDone: false });

  // 视频基本信息
  const [videoTitle, setVideoTitle] = useState(searchParams.get('title') || '');
  const [videoYear, setVideoYear] = useState(searchParams.get('year') || '');
  const [videoCover, setVideoCover] = useState('');
  // 当前源和ID
  const [currentSource, setCurrentSource] = useState(
    searchParams.get('source') || ''
  );
  const [currentId, setCurrentId] = useState(searchParams.get('id') || '');

  // 搜索所需信息
  const [searchTitle] = useState(searchParams.get('stitle') || '');
  const [searchType] = useState(searchParams.get('stype') || '');

  // 是否需要优选
  const [needPrefer, setNeedPrefer] = useState(
    searchParams.get('prefer') === 'true'
  );
  const needPreferRef = useRef(needPrefer);
  useEffect(() => {
    needPreferRef.current = needPrefer;
  }, [needPrefer]);
  // 集数相关
  const [currentEpisodeIndex, setCurrentEpisodeIndex] = useState(0);

  const currentSourceRef = useRef(currentSource);
  const currentIdRef = useRef(currentId);
  const videoTitleRef = useRef(videoTitle);
  const videoYearRef = useRef(videoYear);
  const detailRef = useRef<SearchResult | null>(detail);
  const currentEpisodeIndexRef = useRef(currentEpisodeIndex);

  // 同步最新值到 refs
  useEffect(() => {
    currentSourceRef.current = currentSource;
    currentIdRef.current = currentId;
    detailRef.current = detail;
    currentEpisodeIndexRef.current = currentEpisodeIndex;
    videoTitleRef.current = videoTitle;
    videoYearRef.current = videoYear;
  }, [
    currentSource,
    currentId,
    detail,
    currentEpisodeIndex,
    videoTitle,
    videoYear,
  ]);

  // 视频播放地址
  const [videoUrl, setVideoUrl] = useState('');

  // 总集数
  const totalEpisodes = detail?.episodes?.length || 0;

  // 用于记录是否需要在播放器 ready 后跳转到指定进度
  const resumeTimeRef = useRef<number | null>(null);
  // 上次使用的音量，默认 0.7
  const lastVolumeRef = useRef<number>(0.7);

  // 换源相关状态
  const [availableSources, setAvailableSources] = useState<SearchResult[]>([]);
  const [sourceSearchLoading, setSourceSearchLoading] = useState(false);
  const [sourceSearchError, setSourceSearchError] = useState<string | null>(
    null
  );

  // 优选和测速开关
  const [optimizationEnabled] = useState<boolean>(() => {
    if (typeof window !== 'undefined') {
      const saved = localStorage.getItem('enableOptimization');
      if (saved !== null) {
        try {
          return JSON.parse(saved);
        } catch {
          /* ignore */
        }
      }
    }
    return true;
  });

  // 保存优选时的测速结果，避免EpisodeSelector重复测速
  const [precomputedVideoInfo, setPrecomputedVideoInfo] = useState<
    Map<string, SourceTestResult>
  >(new Map());

  // 折叠状态（仅在 lg 及以上屏幕有效）
  const [isEpisodeSelectorCollapsed, setIsEpisodeSelectorCollapsed] =
    useState(false);

  // 换源加载状态
  const [isVideoLoading, setIsVideoLoading] = useState(true);
  const [videoLoadingStage, setVideoLoadingStage] = useState<
    'initing' | 'sourceChanging'
  >('initing');

  // 播放进度保存相关
  const saveIntervalRef = useRef<NodeJS.Timeout | null>(null);
  const lastSaveTimeRef = useRef<number>(0);

  const artPlayerRef = useRef<any>(null);
  const artRef = useRef<HTMLDivElement | null>(null);

  // 卡顿监测：播放中 90 秒内缓冲 3 次即判定持续卡顿，自动换到更流畅的线路
  const stallMonitorRef = useRef(new StallMonitor(3, 90_000));
  const lastSeekAtRef = useRef(0);
  const autoSwitchTriedRef = useRef<Set<string>>(new Set());
  const autoSwitchCountRef = useRef(0);
  const MAX_AUTO_SWITCH = 2;
  const availableSourcesRef = useRef<SearchResult[]>([]);
  const precomputedVideoInfoRef = useRef<Map<string, SourceTestResult>>(
    new Map()
  );
  const handleSourceChangeRef = useRef<
    ((source: string, id: string, title: string) => Promise<void>) | null
  >(null);

  // -----------------------------------------------------------------------------
  // 工具函数（Utils）
  // -----------------------------------------------------------------------------

  // 播放源优选函数
  const preferBestSource = async (
    sources: SearchResult[]
  ): Promise<SearchResult> => {
    if (sources.length === 1) return sources[0];

    // 将播放源均分为两批，并发测速各批，避免一次性过多请求
    const batchSize = Math.ceil(sources.length / 2);
    const allResults: Array<{
      source: SearchResult;
      testResult: SourceTestResult;
    } | null> = [];

    for (let start = 0; start < sources.length; start += batchSize) {
      const batchSources = sources.slice(start, start + batchSize);
      const batchResults = await Promise.all(
        batchSources.map(async (source) => {
          try {
            // 检查是否有第一集的播放地址
            if (!source.episodes || source.episodes.length === 0) {
              console.warn(`播放源 ${source.source_name} 没有可用的播放地址`);
              return null;
            }

            const episodeUrl =
              source.episodes.length > 1
                ? source.episodes[1]
                : source.episodes[0];
            const testResult = await getVideoResolutionFromM3u8(episodeUrl);

            return {
              source,
              testResult,
            };
          } catch (error) {
            return null;
          }
        })
      );
      allResults.push(...batchResults);
    }

    // 等待所有测速完成，包含成功和失败的结果
    // 保存所有测速结果到 precomputedVideoInfo，供 EpisodeSelector 使用（包含错误结果）
    const newVideoInfoMap = new Map<
      string,
      {
        quality: string;
        loadSpeed: string;
        pingTime: number;
        bitrateKbps?: number;
        hasError?: boolean;
      }
    >();
    allResults.forEach((result, index) => {
      const source = sources[index];
      const sourceKey = `${source.source}-${source.id}`;

      if (result) {
        // 成功的结果
        newVideoInfoMap.set(sourceKey, result.testResult);
      }
    });

    // 过滤出成功的结果用于优选计算
    const successfulResults = allResults.filter(Boolean) as Array<{
      source: SearchResult;
      testResult: SourceTestResult;
    }>;

    setPrecomputedVideoInfo(newVideoInfoMap);

    if (successfulResults.length === 0) {
      console.warn('所有播放源测速都失败，使用第一个播放源');
      return sources[0];
    }

    // 找出所有有效速度的最大值，用于线性映射
    const validSpeeds = successfulResults
      .map((result) => {
        const speedStr = result.testResult.loadSpeed;
        if (speedStr === '未知' || speedStr === '测量中...') return 0;

        const match = speedStr.match(/^([\d.]+)\s*(KB\/s|MB\/s)$/);
        if (!match) return 0;

        const value = parseFloat(match[1]);
        const unit = match[2];
        return unit === 'MB/s' ? value * 1024 : value; // 统一转换为 KB/s
      })
      .filter((speed) => speed > 0);

    const maxSpeed = validSpeeds.length > 0 ? Math.max(...validSpeeds) : 1024; // 默认1MB/s作为基准

    // 找出所有有效延迟的最小值和最大值，用于线性映射
    const validPings = successfulResults
      .map((result) => result.testResult.pingTime)
      .filter((ping) => ping > 0);

    const minPing = validPings.length > 0 ? Math.min(...validPings) : 50;
    const maxPing = validPings.length > 0 ? Math.max(...validPings) : 1000;

    // 计算每个结果的评分
    const resultsWithScore = successfulResults.map((result) => ({
      ...result,
      score: calculateSourceScore(
        result.testResult,
        maxSpeed,
        minPing,
        maxPing
      ),
    }));

    // 按综合评分排序，选择最佳播放源
    resultsWithScore.sort((a, b) => b.score - a.score);

    console.log('播放源评分排序结果:');
    resultsWithScore.forEach((result, index) => {
      console.log(
        `${index + 1}. ${
          result.source.source_name
        } - 评分: ${result.score.toFixed(2)} (${result.testResult.quality}, ${
          result.testResult.loadSpeed
        }, ${result.testResult.pingTime}ms)`
      );
    });

    // 画质过滤：测速失败（失效/超时）的源不再展示；只保留 1080p 及以上
    // （读不到分辨率的"未知"视为通过，避免 Safari 等环境全部被误删）。
    // 若没有任何 1080p+ 的源，则退回到全部可用源，保证仍能播放。
    const isHd = (q: string) =>
      q === '4K' || q === '2K' || q === '1080p' || q === '未知';
    const hdResults = resultsWithScore.filter((r) =>
      isHd(r.testResult.quality)
    );
    const pool = hdResults.length > 0 ? hdResults : resultsWithScore;
    const aliveKeys = new Set(
      pool.map((r) => `${r.source.source}-${r.source.id}`)
    );
    setAvailableSources((prev) =>
      prev.filter((s) => aliveKeys.has(`${s.source}-${s.id}`))
    );
    if (hdResults.length === 0) {
      console.warn('没有 1080p 及以上的播放源，已回退到全部可用源');
    }

    // 先保证流畅（下载速度跟得上片源码率），流畅的线路里再按延迟快和高清选
    // （见 src/lib/source-pick.ts）。播放中若持续卡顿，再按流畅度自动换源
    const picked = pickSource(pool) ?? pool[0];
    const h = headroom(picked.testResult);
    console.log(
      `选中播放源：${picked.source.source_name}（${picked.testResult.quality}，` +
        `${picked.testResult.loadSpeed}，码率 ${
          picked.testResult.bitrateKbps ?? '未知'
        } kbps，余量 ${h ? h.toFixed(2) : '未知'}，延迟 ${
          picked.testResult.pingTime
        }ms）`
    );
    return picked.source;
  };

  // 计算播放源综合评分
  const calculateSourceScore = (
    testResult: {
      quality: string;
      loadSpeed: string;
      pingTime: number;
    },
    maxSpeed: number,
    minPing: number,
    maxPing: number
  ): number => {
    let score = 0;

    // 分辨率评分 (40% 权重)
    const qualityScore = (() => {
      switch (testResult.quality) {
        case '4K':
          return 100;
        case '2K':
          return 85;
        case '1080p':
          return 75;
        case '720p':
          return 60;
        case '480p':
          return 40;
        case 'SD':
          return 20;
        default:
          return 0;
      }
    })();
    score += qualityScore * 0.4;

    // 下载速度评分 (40% 权重) - 基于最大速度线性映射
    const speedScore = (() => {
      const speedStr = testResult.loadSpeed;
      if (speedStr === '未知' || speedStr === '测量中...') return 30;

      // 解析速度值
      const match = speedStr.match(/^([\d.]+)\s*(KB\/s|MB\/s)$/);
      if (!match) return 30;

      const value = parseFloat(match[1]);
      const unit = match[2];
      const speedKBps = unit === 'MB/s' ? value * 1024 : value;

      // 基于最大速度线性映射，最高100分
      const speedRatio = speedKBps / maxSpeed;
      return Math.min(100, Math.max(0, speedRatio * 100));
    })();
    score += speedScore * 0.4;

    // 网络延迟评分 (20% 权重) - 基于延迟范围线性映射
    const pingScore = (() => {
      const ping = testResult.pingTime;
      if (ping <= 0) return 0; // 无效延迟给默认分

      // 如果所有延迟都相同，给满分
      if (maxPing === minPing) return 100;

      // 线性映射：最低延迟=100分，最高延迟=0分
      const pingRatio = (maxPing - ping) / (maxPing - minPing);
      return Math.min(100, Math.max(0, pingRatio * 100));
    })();
    score += pingScore * 0.2;

    return Math.round(score * 100) / 100; // 保留两位小数
  };

  // 更新视频地址
  const updateVideoUrl = (
    detailData: SearchResult | null,
    episodeIndex: number
  ) => {
    if (
      !detailData ||
      !detailData.episodes ||
      episodeIndex >= detailData.episodes.length
    ) {
      setVideoUrl('');
      return;
    }
    const newUrl = detailData?.episodes[episodeIndex] || '';
    if (newUrl !== videoUrl) {
      setVideoUrl(newUrl);
    }
  };

  const ensureVideoSource = (video: HTMLVideoElement | null, url: string) => {
    if (!video || !url) return;
    const sources = Array.from(video.getElementsByTagName('source'));
    // 反嗅探：hls.js 走 MSE 播放（video.src 是 blob:），页面里不出现片源地址，
    // 夸克等浏览器扫描 <video>/<source> 拿不到 m3u8。只有不支持 hls.js、
    // 必须靠浏览器原生播放 HLS 的环境（旧版 iOS Safari）才挂 <source>
    if (Hls && Hls.isSupported()) {
      sources.forEach((s) => s.remove());
    } else if (!sources.some((s) => s.src === url)) {
      // 移除旧的 source，保持唯一
      sources.forEach((s) => s.remove());
      const sourceEl = document.createElement('source');
      sourceEl.src = url;
      video.appendChild(sourceEl);
    }

    // 禁止「视频另存为 / 下载」
    video.setAttribute('controlsList', 'nodownload');
    video.oncontextmenu = (e) => e.preventDefault();

    // 始终允许远程播放（AirPlay / Cast）
    video.disableRemotePlayback = false;
    // 如果曾经有禁用属性，移除之
    if (video.hasAttribute('disableRemotePlayback')) {
      video.removeAttribute('disableRemotePlayback');
    }
  };

  // 去广告：整段删除插播的赌博 / 推广切片（见 src/lib/m3u8-adfilter.js）
  function filterAdsFromM3U8(m3u8Content: string): string {
    if (!m3u8Content) return '';
    const result = filterM3U8Ads(m3u8Content);
    if (result.removedBlocks > 0) {
      console.info(
        `[去广告] 已移除 ${result.removedBlocks} 段插播，共 ${result.removedSeconds}s`
      );
    }
    return result.content;
  }

  class CustomHlsJsLoader extends Hls.DefaultConfig.loader {
    constructor(config: any) {
      super(config);
      const load = this.load.bind(this);
      this.load = function (context: any, config: any, callbacks: any) {
        // 拦截manifest和level请求
        if (
          (context as any).type === 'manifest' ||
          (context as any).type === 'level'
        ) {
          const onSuccess = callbacks.onSuccess;
          callbacks.onSuccess = function (
            response: any,
            stats: any,
            context: any
          ) {
            // 如果是m3u8文件，处理内容以移除广告分段
            if (response.data && typeof response.data === 'string') {
              // 过滤掉广告段 - 实现更精确的广告过滤逻辑
              response.data = filterAdsFromM3U8(response.data);
            }
            return onSuccess(response, stats, context, null);
          };
        }
        // 执行原始load方法
        load(context, config, callbacks);
      };
    }
  }

  // 当集数索引变化时自动更新视频地址
  useEffect(() => {
    updateVideoUrl(detail, currentEpisodeIndex);
  }, [detail, currentEpisodeIndex]);

  // 进入页面时直接获取全部源信息
  useEffect(() => {
    const fetchSourceDetail = async (
      source: string,
      id: string
    ): Promise<SearchResult[]> => {
      try {
        const detailResponse = await fetch(
          `/api/detail?source=${source}&id=${id}`
        );
        if (!detailResponse.ok) {
          throw new Error('获取视频详情失败');
        }
        const detailData = (await detailResponse.json()) as SearchResult;
        setAvailableSources([detailData]);
        return [detailData];
      } catch (err) {
        console.error('获取视频详情失败:', err);
        return [];
      } finally {
        setSourceSearchLoading(false);
      }
    };
    const fetchSourcesData = async (query: string): Promise<SearchResult[]> => {
      // 根据搜索词获取全部源信息
      try {
        const response = await fetch(
          `/api/search?q=${encodeURIComponent(query.trim())}`
        );
        if (!response.ok) {
          throw new Error('搜索失败');
        }
        const data = await response.json();

        // 处理搜索结果，根据规则过滤
        const results = data.results.filter(
          (result: SearchResult) =>
            result.title.replaceAll(' ', '').toLowerCase() ===
              videoTitleRef.current.replaceAll(' ', '').toLowerCase() &&
            (videoYearRef.current
              ? result.year.toLowerCase() === videoYearRef.current.toLowerCase()
              : true) &&
            (searchType
              ? (searchType === 'tv' && result.episodes.length > 1) ||
                (searchType === 'movie' && result.episodes.length === 1)
              : true)
        );
        setAvailableSources(results);
        return results;
      } catch (err) {
        setSourceSearchError(err instanceof Error ? err.message : '搜索失败');
        setAvailableSources([]);
        return [];
      } finally {
        setSourceSearchLoading(false);
      }
    };

    const initAll = async () => {
      if (!currentSource && !currentId && !videoTitle && !searchTitle) {
        setError('缺少必要参数');
        setLoading(false);
        return;
      }
      setLoading(true);
      setLoadingStage(currentSource && currentId ? 'fetching' : 'searching');
      setLoadingMessage(
        currentSource && currentId
          ? '🎬 正在获取视频详情...'
          : '🔍 正在搜索播放源...'
      );

      let sourcesInfo = await fetchSourcesData(searchTitle || videoTitle);
      if (
        currentSource &&
        currentId &&
        !sourcesInfo.some(
          (source) => source.source === currentSource && source.id === currentId
        )
      ) {
        sourcesInfo = await fetchSourceDetail(currentSource, currentId);
      }
      if (sourcesInfo.length === 0) {
        setError('未找到匹配结果');
        setLoading(false);
        return;
      }

      let detailData: SearchResult = sourcesInfo[0];
      // 指定源和id且无需优选
      if (currentSource && currentId && !needPreferRef.current) {
        const target = sourcesInfo.find(
          (source) => source.source === currentSource && source.id === currentId
        );
        if (target) {
          detailData = target;
        } else {
          setError('未找到匹配结果');
          setLoading(false);
          return;
        }
      }

      // 未指定源和 id 或需要优选，且开启优选开关
      if (
        (!currentSource || !currentId || needPreferRef.current) &&
        optimizationEnabled
      ) {
        setLoadingStage('preferring');
        setLoadingMessage('⚡ 正在优选最佳播放源...');

        detailData = await preferBestSource(sourcesInfo);
      }

      console.log(detailData.source, detailData.id);

      setNeedPrefer(false);
      setCurrentSource(detailData.source);
      setCurrentId(detailData.id);
      setVideoYear(detailData.year);
      setVideoTitle(detailData.title || videoTitleRef.current);
      setVideoCover(detailData.poster);
      setDetail(detailData);
      if (currentEpisodeIndex >= detailData.episodes.length) {
        setCurrentEpisodeIndex(0);
      }

      // 规范URL参数
      const newUrl = new URL(window.location.href);
      newUrl.searchParams.set('source', detailData.source);
      newUrl.searchParams.set('id', detailData.id);
      newUrl.searchParams.set('year', detailData.year);
      newUrl.searchParams.set('title', detailData.title);
      newUrl.searchParams.delete('prefer');
      window.history.replaceState({}, '', newUrl.toString());

      setLoadingStage('ready');
      setLoadingMessage('✨ 准备就绪，即将开始播放...');

      // 短暂延迟让用户看到完成状态
      setTimeout(() => {
        setLoading(false);
      }, 1000);
    };

    initAll();
  }, []);

  // 播放记录处理
  useEffect(() => {
    // 仅在初次挂载时检查播放记录
    const initFromHistory = async () => {
      if (!currentSource || !currentId) return;

      try {
        const allRecords = await getAllPlayRecords();
        const key = generateStorageKey(currentSource, currentId);
        const record = allRecords[key];

        if (record) {
          const targetIndex = record.index - 1;
          const targetTime = record.play_time;

          // 更新当前选集索引
          if (targetIndex !== currentEpisodeIndex) {
            setCurrentEpisodeIndex(targetIndex);
          }

          // 保存待恢复的播放进度，待播放器就绪后跳转
          resumeTimeRef.current = targetTime;
        }
      } catch (err) {
        console.error('读取播放记录失败:', err);
      }
    };

    initFromHistory();
  }, []);

  // 处理换源
  // 持续卡顿时自动换源（保留当前进度）；没有明显更流畅的线路时只提示
  const handleSustainedStall = () => {
    const player = artPlayerRef.current;
    const currentKey = `${currentSourceRef.current}-${currentIdRef.current}`;
    const candidates = availableSourcesRef.current
      .map((s) => ({
        key: `${s.source}-${s.id}`,
        source: s,
        testResult: precomputedVideoInfoRef.current.get(`${s.source}-${s.id}`),
      }))
      .filter(
        (
          c
        ): c is {
          key: string;
          source: SearchResult;
          testResult: SourceTestResult;
        } => !!c.testResult
      );
    const next =
      autoSwitchCountRef.current < MAX_AUTO_SWITCH
        ? pickFallback(candidates, currentKey, autoSwitchTriedRef.current)
        : undefined;
    stallMonitorRef.current.reset();
    if (next && handleSourceChangeRef.current) {
      autoSwitchTriedRef.current.add(currentKey);
      autoSwitchCountRef.current += 1;
      console.warn(`[卡顿] 持续缓冲，自动切换到 ${next.source.source_name}`);
      if (player) {
        player.notice.show = `当前线路卡顿，已切换到更流畅的「${next.source.source_name}」`;
      }
      handleSourceChangeRef.current(
        next.source.source,
        next.source.id,
        next.source.title
      );
    } else if (player) {
      player.notice.show = '当前线路较卡，可在右侧「换源」中换一个线路';
    }
  };

  const handleSourceChange = async (
    newSource: string,
    newId: string,
    newTitle: string
  ) => {
    try {
      // 显示换源加载状态
      setVideoLoadingStage('sourceChanging');
      setIsVideoLoading(true);

      // 记录当前播放进度（仅在同一集数切换时恢复）
      const currentPlayTime = artPlayerRef.current?.currentTime || 0;
      console.log('换源前当前播放时间:', currentPlayTime);

      // 清除前一个历史记录
      if (currentSourceRef.current && currentIdRef.current) {
        try {
          await deletePlayRecord(
            currentSourceRef.current,
            currentIdRef.current
          );
          console.log('已清除前一个播放记录');
        } catch (err) {
          console.error('清除播放记录失败:', err);
        }
      }

      const newDetail = availableSources.find(
        (source) => source.source === newSource && source.id === newId
      );
      if (!newDetail) {
        setError('未找到匹配结果');
        return;
      }

      // 尝试跳转到当前正在播放的集数
      let targetIndex = currentEpisodeIndex;

      // 如果当前集数超出新源的范围，则跳转到第一集
      if (!newDetail.episodes || targetIndex >= newDetail.episodes.length) {
        targetIndex = 0;
      }

      // 如果仍然是同一集数且播放进度有效，则在播放器就绪后恢复到原始进度
      if (targetIndex !== currentEpisodeIndex) {
        resumeTimeRef.current = 0;
      } else if (
        (!resumeTimeRef.current || resumeTimeRef.current === 0) &&
        currentPlayTime > 1
      ) {
        resumeTimeRef.current = currentPlayTime;
      }

      // 更新URL参数（不刷新页面）
      const newUrl = new URL(window.location.href);
      newUrl.searchParams.set('source', newSource);
      newUrl.searchParams.set('id', newId);
      newUrl.searchParams.set('year', newDetail.year);
      window.history.replaceState({}, '', newUrl.toString());

      setVideoTitle(newDetail.title || newTitle);
      setVideoYear(newDetail.year);
      setVideoCover(newDetail.poster);
      setCurrentSource(newSource);
      setCurrentId(newId);
      setDetail(newDetail);
      setCurrentEpisodeIndex(targetIndex);
    } catch (err) {
      // 隐藏换源加载状态
      setIsVideoLoading(false);
      setError(err instanceof Error ? err.message : '换源失败');
    }
  };

  // 供播放器事件回调读取最新值
  handleSourceChangeRef.current = handleSourceChange;
  availableSourcesRef.current = availableSources;
  precomputedVideoInfoRef.current = precomputedVideoInfo;

  useEffect(() => {
    document.addEventListener('keydown', handleKeyboardShortcuts);
    return () => {
      document.removeEventListener('keydown', handleKeyboardShortcuts);
    };
  }, []);

  // ---------------------------------------------------------------------------
  // 集数切换
  // ---------------------------------------------------------------------------
  // 处理集数切换
  const handleEpisodeChange = (episodeNumber: number) => {
    if (episodeNumber >= 0 && episodeNumber < totalEpisodes) {
      // 在更换集数前保存当前播放进度
      if (artPlayerRef.current && artPlayerRef.current.paused) {
        saveCurrentPlayProgress();
      }
      setCurrentEpisodeIndex(episodeNumber);
    }
  };

  const handlePreviousEpisode = () => {
    const d = detailRef.current;
    const idx = currentEpisodeIndexRef.current;
    if (d && d.episodes && idx > 0) {
      if (artPlayerRef.current && !artPlayerRef.current.paused) {
        saveCurrentPlayProgress();
      }
      setCurrentEpisodeIndex(idx - 1);
    }
  };

  const handleNextEpisode = () => {
    const d = detailRef.current;
    const idx = currentEpisodeIndexRef.current;
    if (d && d.episodes && idx < d.episodes.length - 1) {
      if (artPlayerRef.current && !artPlayerRef.current.paused) {
        saveCurrentPlayProgress();
      }
      setCurrentEpisodeIndex(idx + 1);
    }
  };

  // ---------------------------------------------------------------------------
  // 键盘快捷键
  // ---------------------------------------------------------------------------
  // 处理全局快捷键
  const handleKeyboardShortcuts = (e: KeyboardEvent) => {
    // 忽略输入框中的按键事件
    if (
      (e.target as HTMLElement).tagName === 'INPUT' ||
      (e.target as HTMLElement).tagName === 'TEXTAREA'
    )
      return;

    // Alt + 左箭头 = 上一集
    if (e.altKey && e.key === 'ArrowLeft') {
      if (detailRef.current && currentEpisodeIndexRef.current > 0) {
        handlePreviousEpisode();
        e.preventDefault();
      }
    }

    // Alt + 右箭头 = 下一集
    if (e.altKey && e.key === 'ArrowRight') {
      const d = detailRef.current;
      const idx = currentEpisodeIndexRef.current;
      if (d && idx < d.episodes.length - 1) {
        handleNextEpisode();
        e.preventDefault();
      }
    }

    // 左箭头 = 快退
    if (!e.altKey && e.key === 'ArrowLeft') {
      if (artPlayerRef.current && artPlayerRef.current.currentTime > 5) {
        artPlayerRef.current.currentTime -= 10;
        e.preventDefault();
      }
    }

    // 右箭头 = 快进
    if (!e.altKey && e.key === 'ArrowRight') {
      if (
        artPlayerRef.current &&
        artPlayerRef.current.currentTime < artPlayerRef.current.duration - 5
      ) {
        artPlayerRef.current.currentTime += 10;
        e.preventDefault();
      }
    }

    // 上箭头 = 音量+
    if (e.key === 'ArrowUp') {
      if (artPlayerRef.current && artPlayerRef.current.volume < 1) {
        artPlayerRef.current.volume =
          Math.round((artPlayerRef.current.volume + 0.1) * 10) / 10;
        artPlayerRef.current.notice.show = `音量: ${Math.round(
          artPlayerRef.current.volume * 100
        )}`;
        e.preventDefault();
      }
    }

    // 下箭头 = 音量-
    if (e.key === 'ArrowDown') {
      if (artPlayerRef.current && artPlayerRef.current.volume > 0) {
        artPlayerRef.current.volume =
          Math.round((artPlayerRef.current.volume - 0.1) * 10) / 10;
        artPlayerRef.current.notice.show = `音量: ${Math.round(
          artPlayerRef.current.volume * 100
        )}`;
        e.preventDefault();
      }
    }

    // 空格 = 播放/暂停
    if (e.key === ' ') {
      if (artPlayerRef.current) {
        artPlayerRef.current.toggle();
        e.preventDefault();
      }
    }

    // f 键 = 切换全屏
    if (e.key === 'f' || e.key === 'F') {
      if (artPlayerRef.current) {
        artPlayerRef.current.fullscreen = !artPlayerRef.current.fullscreen;
        e.preventDefault();
      }
    }
  };

  // ---------------------------------------------------------------------------
  // 播放记录相关
  // ---------------------------------------------------------------------------
  // 保存播放进度
  const saveCurrentPlayProgress = async () => {
    if (
      !artPlayerRef.current ||
      !currentSourceRef.current ||
      !currentIdRef.current ||
      !videoTitleRef.current ||
      !detailRef.current?.source_name
    ) {
      return;
    }

    const player = artPlayerRef.current;
    const currentTime = player.currentTime || 0;
    const duration = player.duration || 0;

    // 如果播放时间太短（少于5秒）或者视频时长无效，不保存
    if (currentTime < 1 || !duration) {
      return;
    }

    try {
      await savePlayRecord(currentSourceRef.current, currentIdRef.current, {
        title: videoTitleRef.current,
        source_name: detailRef.current?.source_name || '',
        year: detailRef.current?.year,
        cover: detailRef.current?.poster || '',
        index: currentEpisodeIndexRef.current + 1, // 转换为1基索引
        total_episodes: detailRef.current?.episodes.length || 1,
        play_time: Math.floor(currentTime),
        total_time: Math.floor(duration),
        save_time: Date.now(),
        search_title: searchTitle,
      });

      lastSaveTimeRef.current = Date.now();
      console.log('播放进度已保存:', {
        title: videoTitleRef.current,
        episode: currentEpisodeIndexRef.current + 1,
        year: detailRef.current?.year,
        progress: `${Math.floor(currentTime)}/${Math.floor(duration)}`,
      });
    } catch (err) {
      console.error('保存播放进度失败:', err);
    }
  };

  useEffect(() => {
    // 页面即将卸载时保存播放进度
    const handleBeforeUnload = () => {
      saveCurrentPlayProgress();
    };

    // 页面可见性变化时保存播放进度
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        saveCurrentPlayProgress();
      }
    };

    // 添加事件监听器
    window.addEventListener('beforeunload', handleBeforeUnload);
    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      // 清理事件监听器
      window.removeEventListener('beforeunload', handleBeforeUnload);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [currentEpisodeIndex, detail, artPlayerRef.current]);

  // 清理定时器
  useEffect(() => {
    return () => {
      if (saveIntervalRef.current) {
        clearInterval(saveIntervalRef.current);
      }
    };
  }, []);

  // ---------------------------------------------------------------------------
  // 收藏相关
  // ---------------------------------------------------------------------------
  // 每当 source 或 id 变化时检查收藏状态
  useEffect(() => {
    if (!currentSource || !currentId) return;
    (async () => {
      try {
        const fav = await isFavorited(currentSource, currentId);
        setFavorited(fav);
      } catch (err) {
        console.error('检查收藏状态失败:', err);
      }
    })();
  }, [currentSource, currentId]);

  // 监听收藏数据更新事件
  useEffect(() => {
    if (!currentSource || !currentId) return;

    const unsubscribe = subscribeToDataUpdates(
      'favoritesUpdated',
      (favorites: Record<string, any>) => {
        const key = generateStorageKey(currentSource, currentId);
        const isFav = !!favorites[key];
        setFavorited(isFav);
      }
    );

    return unsubscribe;
  }, [currentSource, currentId]);

  // 切换收藏
  const handleToggleFavorite = async () => {
    if (
      !videoTitleRef.current ||
      !detailRef.current ||
      !currentSourceRef.current ||
      !currentIdRef.current
    )
      return;

    try {
      if (favorited) {
        // 如果已收藏，删除收藏
        await deleteFavorite(currentSourceRef.current, currentIdRef.current);
        setFavorited(false);
      } else {
        // 如果未收藏，添加收藏
        await saveFavorite(currentSourceRef.current, currentIdRef.current, {
          title: videoTitleRef.current,
          source_name: detailRef.current?.source_name || '',
          year: detailRef.current?.year,
          cover: detailRef.current?.poster || '',
          total_episodes: detailRef.current?.episodes.length || 1,
          save_time: Date.now(),
          search_title: searchTitle,
        });
        setFavorited(true);
      }
    } catch (err) {
      console.error('切换收藏失败:', err);
    }
  };

  useEffect(() => {
    if (
      !Artplayer ||
      !Hls ||
      !videoUrl ||
      loading ||
      currentEpisodeIndex === null ||
      !artRef.current
    ) {
      return;
    }

    // 确保选集索引有效
    if (
      !detail ||
      !detail.episodes ||
      currentEpisodeIndex >= detail.episodes.length ||
      currentEpisodeIndex < 0
    ) {
      setError(`选集索引无效，当前共 ${totalEpisodes} 集`);
      return;
    }

    if (!videoUrl) {
      setError('视频地址无效');
      return;
    }
    console.log(videoUrl);

    // 新的一集 / 新线路：重新允许跳片头片尾
    skipStateRef.current = { ready: false, outroDone: false };
    skipEnabledRef.current = loadSkipEnabled();
    skipConfigRef.current = loadSkipConfig(videoTitleRef.current);

    // 检测是否为WebKit浏览器
    const isWebkit =
      typeof window !== 'undefined' &&
      typeof (window as any).webkitConvertPointFromNodeToPage === 'function';

    // 非WebKit浏览器且播放器已存在，使用switch方法切换
    if (!isWebkit && artPlayerRef.current) {
      artPlayerRef.current.switch = videoUrl;
      artPlayerRef.current.title = `${videoTitle} - 第${
        currentEpisodeIndex + 1
      }集`;
      artPlayerRef.current.poster = processImageUrl(videoCover);
      if (artPlayerRef.current?.video) {
        ensureVideoSource(
          artPlayerRef.current.video as HTMLVideoElement,
          videoUrl
        );
      }
      return;
    }

    // WebKit浏览器或首次创建：销毁之前的播放器实例并创建新的
    if (artPlayerRef.current) {
      if (artPlayerRef.current.video && artPlayerRef.current.video.hls) {
        artPlayerRef.current.video.hls.destroy();
      }
      // 销毁播放器实例
      artPlayerRef.current.destroy();
      artPlayerRef.current = null;
    }

    try {
      // 创建新的播放器实例
      Artplayer.PLAYBACK_RATE = [0.5, 0.75, 1, 1.25, 1.5, 2, 3];
      Artplayer.USE_RAF = true;

      artPlayerRef.current = new Artplayer({
        container: artRef.current,
        url: videoUrl,
        poster: processImageUrl(videoCover),
        volume: 0.7,
        isLive: false,
        muted: false,
        autoplay: true,
        pip: true,
        autoSize: false,
        autoMini: false,
        screenshot: false,
        setting: true,
        loop: false,
        flip: false,
        playbackRate: true,
        aspectRatio: false,
        fullscreen: true,
        fullscreenWeb: true,
        subtitleOffset: false,
        miniProgressBar: false,
        mutex: true,
        playsInline: true,
        autoPlayback: false,
        airplay: true,
        theme: '#ffffff',
        lang: 'zh-cn',
        hotkey: false,
        fastForward: true,
        autoOrientation: true,
        lock: true,
        moreVideoAttr: {
          crossOrigin: 'anonymous',
        },
        // HLS 支持配置
        customType: {
          m3u8: function (video: HTMLVideoElement, url: string) {
            if (!Hls) {
              console.error('HLS.js 未加载');
              return;
            }

            if (video.hls) {
              video.hls.destroy();
            }
            // 新的一集 / 新线路：重新开始统计卡顿
            stallMonitorRef.current.reset();
            const hls = new Hls({
              debug: false, // 关闭日志
              enableWorker: true, // WebWorker 解码，降低主线程压力
              // 片源都是点播（VOD），低延迟直播模式只会让缓冲更激进、更容易卡
              lowLatencyMode: false,

              /* 缓冲：点播优先流畅，多缓冲一些以吸收采集站 CDN 的速度波动 */
              maxBufferLength: 90, // 前向缓冲目标 90s
              maxMaxBufferLength: 300, // 网速好时最多缓冲 5 分钟
              maxBufferSize: 200 * 1000 * 1000, // 200MB（1080p/4K 高码率 30s 就可能超过 60MB）
              backBufferLength: 60, // 保留 60s 已播放内容，回退不用重新下载
              startFragPrefetch: true, // 起播时预取下一个分片
              maxBufferHole: 0.5, // 分片间小空洞直接跳过，避免卡住
              nudgeMaxRetry: 8,

              /* 采集站 CDN 偶发慢 / 失败：多给几次重试，避免一次超时就卡死 */
              fragLoadPolicy: {
                default: {
                  maxTimeToFirstByteMs: 15000,
                  maxLoadTimeMs: 60000,
                  timeoutRetry: {
                    maxNumRetry: 4,
                    retryDelayMs: 0,
                    maxRetryDelayMs: 0,
                  },
                  errorRetry: {
                    maxNumRetry: 6,
                    retryDelayMs: 1000,
                    maxRetryDelayMs: 8000,
                  },
                },
              },

              /* 自定义loader */
              loader: blockAdEnabledRef.current
                ? CustomHlsJsLoader
                : Hls.DefaultConfig.loader,
            });

            hls.loadSource(url);
            hls.attachMedia(video);
            video.hls = hls;

            ensureVideoSource(video, url);

            hls.on(Hls.Events.ERROR, function (event: any, data: any) {
              console.error('HLS Error:', event, data);
              if (data.fatal) {
                switch (data.type) {
                  case Hls.ErrorTypes.NETWORK_ERROR:
                    console.log('网络错误，尝试恢复...');
                    hls.startLoad();
                    break;
                  case Hls.ErrorTypes.MEDIA_ERROR:
                    console.log('媒体错误，尝试恢复...');
                    hls.recoverMediaError();
                    break;
                  default:
                    console.log('无法恢复的错误');
                    hls.destroy();
                    break;
                }
              }
            });
          },
        },
        icons: {
          loading:
            '<img src="data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSI1MCIgaGVpZ2h0PSI1MCIgdmlld0JveD0iMCAwIDUwIDUwIj48cGF0aCBkPSJNMjUuMjUxIDYuNDYxYy0xMC4zMTggMC0xOC42ODMgOC4zNjUtMTguNjgzIDE4LjY4M2g0LjA2OGMwLTguMDcgNi41NDUtMTQuNjE1IDE0LjYxNS0xNC42MTVWNi40NjF6IiBmaWxsPSIjMDA5Njg4Ij48YW5pbWF0ZVRyYW5zZm9ybSBhdHRyaWJ1dGVOYW1lPSJ0cmFuc2Zvcm0iIGF0dHJpYnV0ZVR5cGU9IlhNTCIgZHVyPSIxcyIgZnJvbT0iMCAyNSAyNSIgcmVwZWF0Q291bnQ9ImluZGVmaW5pdGUiIHRvPSIzNjAgMjUgMjUiIHR5cGU9InJvdGF0ZSIvPjwvcGF0aD48L3N2Zz4=">',
        },
        settings: [
          {
            html: '去广告',
            icon: '<text x="50%" y="50%" font-size="20" font-weight="bold" text-anchor="middle" dominant-baseline="middle" fill="#ffffff">AD</text>',
            tooltip: blockAdEnabled ? '已开启' : '已关闭',
            onClick() {
              const newVal = !blockAdEnabled;
              try {
                localStorage.setItem('enable_blockad', String(newVal));
                if (artPlayerRef.current) {
                  resumeTimeRef.current = artPlayerRef.current.currentTime;
                  if (
                    artPlayerRef.current.video &&
                    artPlayerRef.current.video.hls
                  ) {
                    artPlayerRef.current.video.hls.destroy();
                  }
                  artPlayerRef.current.destroy();
                  artPlayerRef.current = null;
                }
                setBlockAdEnabled(newVal);
              } catch (_) {
                // ignore
              }
              return newVal ? '当前开启' : '当前关闭';
            },
          },
          {
            name: 'skip-switch',
            html: '跳过片头片尾',
            icon: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#ffffff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="5 4 15 12 5 20 5 4"/><line x1="19" y1="5" x2="19" y2="19"/></svg>',
            switch: skipEnabledRef.current,
            onSwitch(item: any) {
              const next = !item.switch;
              skipEnabledRef.current = next;
              saveSkipEnabled(next);
              const cfg = skipConfigRef.current;
              const art = artPlayerRef.current;
              if (art) {
                art.notice.show =
                  next && !cfg.intro && !cfg.outro
                    ? '已开启，请在下方设置片头/片尾时长'
                    : next
                    ? '已开启自动跳过片头片尾'
                    : '已关闭自动跳过片头片尾';
              }
              return next;
            },
          },
          ...(['intro', 'outro'] as const).map((part) => ({
            name: `skip-${part}`,
            html: part === 'intro' ? '片头时长' : '片尾时长',
            icon: '<svg width="22" height="22" viewBox="0 0 24 24"><path fill="#ffffff" fill-rule="evenodd" d="M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm0 2a8 8 0 1 1 0 16 8 8 0 0 1 0-16zm-1 3h2v4.6l3.2 1.9-1 1.7L11 12.7z"/></svg>',
            tooltip: formatSkip(skipConfigRef.current[part]),
            width: 200,
            selector: [
              {
                html: part === 'intro' ? '设为当前位置' : '从当前位置算起',
                value: -1,
              },
              ...SKIP_PRESETS.map((sec) => ({
                html: formatSkip(sec),
                value: sec,
                default: sec === skipConfigRef.current[part],
              })),
            ],
            onSelect(item: any) {
              const art = artPlayerRef.current;
              let sec = Number(item.value) || 0;
              if (sec === -1) {
                const t = art?.currentTime || 0;
                const d = art?.duration || 0;
                sec =
                  part === 'intro'
                    ? Math.floor(t)
                    : d > 0
                    ? Math.max(0, Math.ceil(d - t))
                    : 0;
              }
              const cfg = { ...skipConfigRef.current, [part]: sec };
              skipConfigRef.current = cfg;
              saveSkipConfig(videoTitleRef.current, cfg);
              // 设了时长就顺手打开开关
              if (sec > 0 && !skipEnabledRef.current) {
                skipEnabledRef.current = true;
                saveSkipEnabled(true);
                art?.setting?.update?.({ name: 'skip-switch', switch: true });
              }
              if (art) {
                art.notice.show = `${
                  part === 'intro' ? '片头' : '片尾'
                }：${formatSkip(sec)}（本剧所有集通用）`;
              }
              return formatSkip(sec);
            },
          })),
        ],
        // 控制栏配置
        controls: [
          {
            position: 'left',
            index: 13,
            html: '<i class="art-icon flex"><svg width="22" height="22" viewBox="0 0 22 22" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M6 18l8.5-6L6 6v12zM16 6v12h2V6h-2z" fill="currentColor"/></svg></i>',
            tooltip: '播放下一集',
            click: function () {
              handleNextEpisode();
            },
          },
        ],
      });

      // 监听播放器事件
      artPlayerRef.current.on('ready', () => {
        setError(null);
      });

      // 手机端全屏：按画面方向锁定屏幕（横向片源直接横屏），退出全屏解锁
      artPlayerRef.current.on('fullscreen', (state: boolean) => {
        if (state) lockForVideo(artPlayerRef.current?.video);
        else unlockOrientation();
      });

      // 拖动进度条引起的缓冲不算卡顿
      artPlayerRef.current.on('video:seeking', () => {
        lastSeekAtRef.current = Date.now();
      });

      // 播放中缓冲：记录卡顿，持续卡顿则自动换源
      artPlayerRef.current.on('video:waiting', () => {
        const player = artPlayerRef.current;
        if (!player || player.currentTime < 3) return; // 起播缓冲不算
        if (Date.now() - lastSeekAtRef.current < 3000) return;
        if (stallMonitorRef.current.record()) handleSustainedStall();
      });

      artPlayerRef.current.on('video:volumechange', () => {
        lastVolumeRef.current = artPlayerRef.current.volume;
      });

      // 监听视频可播放事件，这时恢复播放进度更可靠
      artPlayerRef.current.on('video:canplay', () => {
        // 若存在需要恢复的播放进度，则跳转
        if (resumeTimeRef.current && resumeTimeRef.current > 0) {
          try {
            const duration = artPlayerRef.current.duration || 0;
            let target = resumeTimeRef.current;
            if (duration && target >= duration - 2) {
              target = Math.max(0, duration - 5);
            }
            artPlayerRef.current.currentTime = target;
            console.log('成功恢复播放进度到:', resumeTimeRef.current);
          } catch (err) {
            console.warn('恢复播放进度失败:', err);
          }
        }
        resumeTimeRef.current = null;

        // 自动跳过片头：每集只在首次可播放时判断一次（恢复进度已在片头之后则不跳），
        // 之后用户拖回片头不再强制跳
        const firstCanPlay = !skipStateRef.current.ready;
        skipStateRef.current.ready = true;
        if (firstCanPlay && skipEnabledRef.current) {
          const player = artPlayerRef.current;
          const to = introSkipTarget(
            skipConfigRef.current,
            player.currentTime || 0,
            player.duration || 0
          );
          if (to !== null) {
            player.currentTime = to;
            setTimeout(() => {
              if (artPlayerRef.current) {
                artPlayerRef.current.notice.show = '已跳过片头';
              }
            }, 50);
          }
        }

        setTimeout(() => {
          if (
            Math.abs(artPlayerRef.current.volume - lastVolumeRef.current) > 0.01
          ) {
            artPlayerRef.current.volume = lastVolumeRef.current;
          }
          artPlayerRef.current.notice.show = '';
        }, 0);

        // 隐藏换源加载状态
        setIsVideoLoading(false);
      });

      artPlayerRef.current.on('error', (err: any) => {
        console.error('播放器错误:', err);
        if (artPlayerRef.current.currentTime > 0) {
          return;
        }
      });

      // 监听视频播放结束事件，自动播放下一集
      artPlayerRef.current.on('video:ended', () => {
        const d = detailRef.current;
        const idx = currentEpisodeIndexRef.current;
        if (d && d.episodes && idx < d.episodes.length - 1) {
          setTimeout(() => {
            setCurrentEpisodeIndex(idx + 1);
          }, 1000);
        }
      });

      artPlayerRef.current.on('video:timeupdate', () => {
        // 自动跳过片尾：有下一集直接切，最后一集则暂停
        if (
          skipEnabledRef.current &&
          skipStateRef.current.ready &&
          !skipStateRef.current.outroDone
        ) {
          const player = artPlayerRef.current;
          if (
            player &&
            !player.paused &&
            inOutro(skipConfigRef.current, player.currentTime, player.duration)
          ) {
            skipStateRef.current.outroDone = true;
            const d = detailRef.current;
            const idx = currentEpisodeIndexRef.current;
            if (d && d.episodes && idx < d.episodes.length - 1) {
              player.notice.show = '已跳过片尾，播放下一集';
              handleNextEpisode();
            } else {
              saveCurrentPlayProgress();
              player.pause();
              player.notice.show = '已跳过片尾';
            }
            return;
          }
        }

        const now = Date.now();
        let interval = 5000;
        if (process.env.NEXT_PUBLIC_STORAGE_TYPE === 'd1') {
          interval = 10000;
        }
        if (process.env.NEXT_PUBLIC_STORAGE_TYPE === 'upstash') {
          interval = 20000;
        }
        if (now - lastSaveTimeRef.current > interval) {
          saveCurrentPlayProgress();
          lastSaveTimeRef.current = now;
        }
      });

      artPlayerRef.current.on('pause', () => {
        saveCurrentPlayProgress();
      });

      if (artPlayerRef.current?.video) {
        ensureVideoSource(
          artPlayerRef.current.video as HTMLVideoElement,
          videoUrl
        );
      }
    } catch (err) {
      console.error('创建播放器失败:', err);
      setError('播放器初始化失败');
    }
  }, [Artplayer, Hls, videoUrl, loading, blockAdEnabled]);

  // 当组件卸载时清理定时器
  useEffect(() => {
    return () => {
      if (saveIntervalRef.current) {
        clearInterval(saveIntervalRef.current);
      }
    };
  }, []);

  if (loading) {
    const stageProgress =
      loadingStage === 'searching' || loadingStage === 'fetching'
        ? 33
        : loadingStage === 'preferring'
        ? 66
        : 100;
    return (
      <PageLayout activePath='/play'>
        <div className='flex min-h-[70vh] items-center justify-center px-6'>
          <div className='w-full max-w-xs text-center'>
            <Spinner size={32} className='mb-6' />
            <p className='text-[17px] font-semibold text-atv-label'>
              {videoTitle || '正在准备播放'}
            </p>
            <p className='mt-1.5 text-[13px] text-atv-secondary'>
              {loadingMessage}
            </p>
            <div
              className='mx-auto mt-6 h-1 w-40 overflow-hidden rounded-full bg-atv-fill/20'
              role='progressbar'
              aria-valuenow={stageProgress}
              aria-valuemin={0}
              aria-valuemax={100}
            >
              <div
                className='h-full rounded-full bg-atv-label transition-all duration-700 ease-apple'
                style={{ width: `${stageProgress}%` }}
              />
            </div>
          </div>
        </div>
      </PageLayout>
    );
  }

  if (error) {
    return (
      <PageLayout activePath='/play'>
        <div className='flex min-h-[70vh] items-center justify-center px-6'>
          <div className='w-full max-w-sm text-center'>
            <CircleAlert
              className='mx-auto mb-5 h-12 w-12 text-atv-secondary'
              strokeWidth={1.5}
            />
            <h2 className='text-[22px] font-semibold tracking-tight text-atv-label'>
              无法播放
            </h2>
            <p className='mt-2 text-[15px] leading-relaxed text-atv-secondary'>
              {error}
            </p>
            <div className='mt-8 flex flex-col gap-3'>
              <button
                onClick={() =>
                  videoTitle
                    ? router.push(`/search?q=${encodeURIComponent(videoTitle)}`)
                    : router.back()
                }
                className='atv-btn-primary h-12 w-full !rounded-xl text-[17px]'
              >
                {videoTitle ? '搜索其他片源' : '返回'}
              </button>
              <button
                onClick={() => window.location.reload()}
                className='atv-btn-secondary h-12 w-full !rounded-xl text-[17px]'
              >
                重试
              </button>
            </div>
          </div>
        </div>
      </PageLayout>
    );
  }

  const metaItems = [
    detail?.year || videoYear,
    detail?.type_name,
    detail?.class,
  ].filter(Boolean) as string[];

  return (
    <PageLayout activePath='/play'>
      <div className={`flex flex-col gap-4 pt-3 sm:pt-5 ${GUTTER}`}>
        {/* 标题行 */}
        <div className='flex items-center justify-between gap-4'>
          <h1 className='min-w-0 truncate text-[20px] font-semibold tracking-tight text-atv-label sm:text-[22px]'>
            {videoTitle || '影片标题'}
            {totalEpisodes > 1 && (
              <span className='ml-2 font-normal text-atv-secondary'>
                第 {currentEpisodeIndex + 1} 集
              </span>
            )}
          </h1>
          {/* 折叠选集面板 - 仅 lg 及以上 */}
          <button
            onClick={() =>
              setIsEpisodeSelectorCollapsed(!isEpisodeSelectorCollapsed)
            }
            className='hidden h-9 shrink-0 items-center gap-1.5 rounded-full bg-atv-fill/15 px-3.5 text-[13px] font-medium text-atv-label/85 transition-colors hover:bg-atv-fill/25 hover:text-atv-label lg:flex'
            aria-pressed={!isEpisodeSelectorCollapsed}
          >
            {isEpisodeSelectorCollapsed ? (
              <PanelRightOpen className='h-4 w-4' />
            ) : (
              <PanelRightClose className='h-4 w-4' />
            )}
            {isEpisodeSelectorCollapsed ? '显示选集' : '隐藏选集'}
          </button>
        </div>

        {/* 播放器和选集 */}
        <div
          className={`grid gap-4 transition-all duration-300 ease-apple lg:h-[500px] xl:h-[650px] 2xl:h-[750px] ${
            isEpisodeSelectorCollapsed
              ? 'grid-cols-1'
              : 'grid-cols-1 md:grid-cols-4'
          }`}
        >
          {/* 播放器 */}
          <div
            className={`h-full transition-all duration-300 ease-apple ${
              isEpisodeSelectorCollapsed ? 'col-span-1' : 'md:col-span-3'
            }`}
          >
            <div className='relative h-[calc((100vw-2rem)*9/16)] max-h-[60vh] w-full sm:h-[300px] lg:h-full lg:max-h-none'>
              <div
                ref={artRef}
                className='h-full w-full overflow-hidden rounded-2xl bg-black shadow-[0_20px_60px_-20px_rgba(0,0,0,0.6)] ring-1 ring-black/5 dark:ring-white/10'
              ></div>

              {/* 换源加载蒙层 */}
              {isVideoLoading && (
                <div className='dark absolute inset-0 z-[500] flex items-center justify-center rounded-2xl bg-black/80 backdrop-blur-md'>
                  <div className='text-center'>
                    <Spinner size={30} className='mb-4 !text-white/80' />
                    <p className='text-[15px] font-medium text-white/90'>
                      {videoLoadingStage === 'sourceChanging'
                        ? '正在切换片源'
                        : '正在加载视频'}
                    </p>
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* 选集和换源 - 移动端始终显示，lg 及以上可折叠 */}
          <div
            className={`h-[340px] transition-all duration-300 ease-apple md:overflow-hidden lg:h-full ${
              isEpisodeSelectorCollapsed
                ? 'md:col-span-1 lg:hidden lg:scale-95 lg:opacity-0'
                : 'md:col-span-1 lg:scale-100 lg:opacity-100'
            }`}
          >
            <EpisodeSelector
              totalEpisodes={totalEpisodes}
              value={currentEpisodeIndex + 1}
              onChange={handleEpisodeChange}
              onSourceChange={handleSourceChange}
              currentSource={currentSource}
              currentId={currentId}
              videoTitle={searchTitle || videoTitle}
              availableSources={availableSources}
              sourceSearchLoading={sourceSearchLoading}
              sourceSearchError={sourceSearchError}
              precomputedVideoInfo={precomputedVideoInfo}
            />
          </div>
        </div>

        {/* 详情 */}
        <div className='mt-4 flex gap-6 border-t border-atv-separator/60 pt-6 sm:gap-8 sm:pt-8'>
          {/* 封面 */}
          <div className='hidden w-44 shrink-0 md:block lg:w-52'>
            <div className='flex aspect-[2/3] items-center justify-center overflow-hidden rounded-xl bg-atv-elevated shadow-card ring-1 ring-black/5 dark:ring-white/[0.06]'>
              {videoCover ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img
                  src={processImageUrl(videoCover)}
                  alt={videoTitle}
                  className='h-full w-full object-cover'
                  referrerPolicy='no-referrer'
                  onError={(e) => {
                    const target = e.target as HTMLImageElement;
                    if (target.dataset.fallback) return;
                    const next = getImageFallbackUrl(videoCover, target.src);
                    if (next) {
                      target.dataset.fallback = '1';
                      target.src = next;
                    }
                  }}
                />
              ) : (
                <span className='text-sm text-atv-tertiary'>暂无封面</span>
              )}
            </div>
          </div>

          {/* 文字 */}
          <div className='min-w-0 flex-1'>
            <div className='flex items-start gap-3'>
              <h2 className='min-w-0 flex-1 text-[28px] font-bold leading-tight tracking-[-0.02em] text-atv-label sm:text-[34px]'>
                {videoTitle || '影片标题'}
              </h2>
              <button
                onClick={(e) => {
                  e.stopPropagation();
                  handleToggleFavorite();
                }}
                className={`atv-btn-secondary mt-1 h-10 shrink-0 px-4 text-[15px] ${
                  favorited ? '!text-atv-red' : ''
                }`}
                aria-pressed={favorited}
              >
                <FavoriteIcon filled={favorited} />
                {favorited ? '已收藏' : '收藏'}
              </button>
            </div>

            {(metaItems.length > 0 || detail?.source_name) && (
              <div className='mt-3 flex flex-wrap items-center gap-x-3 gap-y-2 text-[15px] text-atv-secondary'>
                {metaItems.map((m) => (
                  <span key={m}>{m}</span>
                ))}
                {detail?.source_name && (
                  <span className='rounded-md bg-atv-fill/15 px-2 py-0.5 text-[13px] font-medium text-atv-label/80'>
                    {detail.source_name}
                  </span>
                )}
              </div>
            )}

            {detail?.desc && (
              <p
                className='mt-5 max-w-[68ch] text-[15px] leading-[1.7] text-atv-label/85'
                style={{ whiteSpace: 'pre-line' }}
              >
                {detail.desc}
              </p>
            )}
          </div>
        </div>
      </div>
    </PageLayout>
  );
}

// FavoriteIcon 组件
const FavoriteIcon = ({ filled }: { filled: boolean }) => (
  <Heart
    className={`h-[18px] w-[18px] ${filled ? 'fill-current' : ''}`}
    strokeWidth={2}
  />
);

export default function PlayPage() {
  return (
    <Suspense fallback={<div>Loading...</div>}>
      <PlayPageClient />
    </Suspense>
  );
}
