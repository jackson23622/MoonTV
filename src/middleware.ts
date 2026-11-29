/* eslint-disable no-console */

import { NextRequest, NextResponse } from 'next/server';

import {
  classifyUserAgent,
  isAntiCrawlExempt,
  snifferBlockPage,
} from '@/lib/anti-crawl';
import { getAuthInfoFromCookie } from '@/lib/auth';

const BLOCK_HEADERS = {
  'X-Robots-Tag': 'noindex, nofollow',
  'Cache-Control': 'no-store',
};

export async function middleware(request: NextRequest) {
  const { pathname } = request.nextUrl;

  // 反爬：先于登录校验，拦截嗅探 / 下载类浏览器和脚本爬虫（见 src/lib/anti-crawl.ts）
  if (!isAntiCrawlExempt(pathname)) {
    const verdict = classifyUserAgent(request.headers.get('user-agent'));
    if (verdict === 'sniffer') {
      if (pathname.startsWith('/api')) {
        return NextResponse.json(
          { error: '不支持当前浏览器' },
          { status: 403, headers: BLOCK_HEADERS }
        );
      }
      return new NextResponse(snifferBlockPage(), {
        status: 403,
        headers: {
          ...BLOCK_HEADERS,
          'Content-Type': 'text/html; charset=utf-8',
        },
      });
    }
    if (verdict === 'bot') {
      return new NextResponse('Forbidden', {
        status: 403,
        headers: {
          ...BLOCK_HEADERS,
          'Content-Type': 'text/plain; charset=utf-8',
        },
      });
    }
  }

  // 跳过不需要认证的路径
  if (shouldSkipAuth(pathname)) {
    return NextResponse.next();
  }

  const storageType = process.env.NEXT_PUBLIC_STORAGE_TYPE || 'localstorage';

  // 如果没有设置密码，直接放行
  if (storageType === 'localstorage' && !process.env.PASSWORD) {
    return NextResponse.next();
  }

  // 从cookie获取认证信息
  const authInfo = getAuthInfoFromCookie(request);

  if (!authInfo) {
    return handleAuthFailure(request, pathname);
  }

  // localstorage模式：在middleware中完成验证
  if (storageType === 'localstorage') {
    if (!authInfo.password || authInfo.password !== process.env.PASSWORD) {
      return handleAuthFailure(request, pathname);
    }
    return NextResponse.next();
  }

  // 其他模式：只验证签名
  // 检查是否有用户名（非localStorage模式下密码不存储在cookie中）
  if (!authInfo.username || !authInfo.signature) {
    return handleAuthFailure(request, pathname);
  }

  // 验证签名（如果存在）
  if (authInfo.signature) {
    const isValidSignature = await verifySignature(
      authInfo.username,
      authInfo.signature,
      process.env.PASSWORD || ''
    );

    // 签名验证通过即可
    if (isValidSignature) {
      return NextResponse.next();
    }
  }

  // 签名验证失败或不存在签名
  return handleAuthFailure(request, pathname);
}

// 验证签名
async function verifySignature(
  data: string,
  signature: string,
  secret: string
): Promise<boolean> {
  const encoder = new TextEncoder();
  const keyData = encoder.encode(secret);
  const messageData = encoder.encode(data);

  try {
    // 导入密钥
    const key = await crypto.subtle.importKey(
      'raw',
      keyData,
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['verify']
    );

    // 将十六进制字符串转换为Uint8Array
    const signatureBuffer = new Uint8Array(
      signature.match(/.{1,2}/g)?.map((byte) => parseInt(byte, 16)) || []
    );

    // 验证签名
    return await crypto.subtle.verify(
      'HMAC',
      key,
      signatureBuffer,
      messageData
    );
  } catch (error) {
    console.error('签名验证失败:', error);
    return false;
  }
}

// 处理认证失败的情况
function handleAuthFailure(
  request: NextRequest,
  pathname: string
): NextResponse {
  // 如果是 API 路由，返回 401 状态码
  if (pathname.startsWith('/api')) {
    return new NextResponse('Unauthorized', { status: 401 });
  }

  // 否则重定向到登录页面
  const loginUrl = new URL('/login', request.url);
  // 保留完整的URL，包括查询参数
  const fullUrl = `${pathname}${request.nextUrl.search}`;
  loginUrl.searchParams.set('redirect', fullUrl);
  return NextResponse.redirect(loginUrl);
}

// 判断是否需要跳过认证的路径
function shouldSkipAuth(pathname: string): boolean {
  const skipPaths = [
    '/_next',
    '/favicon.ico',
    '/robots.txt',
    '/manifest.json',
    '/icons/',
    '/logo.png',
    '/screenshot.png',
    '/tv/', // 电视客户端（OrionTV）直播订阅，客户端无法登录
    // 以下原先在 matcher 里排除；matcher 改为覆盖全部页面（反爬需要），免登录行为不变
    '/login',
    '/api/login',
    '/api/register',
    '/api/logout',
    '/api/cron',
    '/api/server-config',
  ];

  return skipPaths.some((path) => pathname.startsWith(path));
}

// 配置middleware匹配规则
export const config = {
  matcher: [
    // 只排除静态资源；登录页等也要经过反爬检查，免登录路径见 shouldSkipAuth
    '/((?!_next/static|_next/image|favicon.ico).*)',
  ],
};
