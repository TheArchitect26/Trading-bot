import { createHash, createHmac } from 'crypto';
import fs from 'fs';
import path from 'path';

export interface S3BackupConfig {
  bucket: string;
  region: string;
  endpoint: string;
  prefix: string;
  accessKeyId: string;
  secretAccessKey: string;
  forcePathStyle: boolean;
}

export function getS3BackupConfig(): S3BackupConfig | null {
  const bucket = (process.env.BACKUP_S3_BUCKET || '').trim();
  const accessKeyId = (process.env.BACKUP_S3_ACCESS_KEY_ID || '').trim();
  const secretAccessKey = (process.env.BACKUP_S3_SECRET_ACCESS_KEY || '').trim();
  if (!bucket || !accessKeyId || !secretAccessKey) {
    return null;
  }
  const region = (process.env.BACKUP_S3_REGION || 'us-east-1').trim() || 'us-east-1';
  const rawEndpoint = (process.env.BACKUP_S3_ENDPOINT || '').trim().replace(/\/+$/, '');
  const forcePathStyle =
    String(process.env.BACKUP_S3_FORCE_PATH_STYLE || '').toLowerCase() === 'true' || Boolean(rawEndpoint);
  const endpoint = rawEndpoint || `https://${bucket}.s3.${region}.amazonaws.com`;
  const prefix = (process.env.BACKUP_S3_PREFIX || 'quantpilot/backups').trim().replace(/^\/+|\/+$/g, '');

  return {
    bucket,
    region,
    endpoint,
    prefix,
    accessKeyId,
    secretAccessKey,
    forcePathStyle,
  };
}

export function isS3BackupConfigured(): boolean {
  return getS3BackupConfig() !== null;
}

function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

function hmacSha256(key: Buffer | string, data: string): Buffer {
  return createHmac('sha256', key).update(data, 'utf8').digest();
}

function deriveSigningKey(secretKey: string, dateStamp: string, region: string, service = 's3'): Buffer {
  const kDate = hmacSha256(`AWS4${secretKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, service);
  return hmacSha256(kService, 'aws4_request');
}

export function buildS3PutRequest(params: {
  config: S3BackupConfig;
  fileName: string;
  body: Buffer;
  checksumSha256Hex?: string;
  now?: Date;
}): { url: string; headers: Record<string, string>; key: string } {
  const { config, fileName, body } = params;
  const now = params.now || new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const objectKey = config.prefix ? `${config.prefix}/${fileName}` : fileName;

  const baseUrl = new URL(config.endpoint);
  const encodedKey = objectKey
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');

  const pathname = config.forcePathStyle
    ? `${baseUrl.pathname.replace(/\/+$/, '')}/${encodeURIComponent(config.bucket)}/${encodedKey}`
    : `${baseUrl.pathname.replace(/\/+$/, '')}/${encodedKey}`;

  const url = `${baseUrl.protocol}//${baseUrl.host}${pathname}`;
  const payloadHash = params.checksumSha256Hex || sha256Hex(body);

  const canonicalHeadersObj: Record<string, string> = {
    'content-type': 'application/x-sqlite3',
    host: baseUrl.host,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
  };
  const signedHeaderKeys = Object.keys(canonicalHeadersObj).sort();
  const canonicalHeaders = signedHeaderKeys.map((k) => `${k}:${canonicalHeadersObj[k]}\n`).join('');
  const signedHeaders = signedHeaderKeys.join(';');

  const canonicalRequest = ['PUT', pathname, '', canonicalHeaders, signedHeaders, payloadHash].join('\n');
  const credentialScope = `${dateStamp}/${config.region}/s3/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, credentialScope, sha256Hex(canonicalRequest)].join('\n');

  const signingKey = deriveSigningKey(config.secretAccessKey, dateStamp, config.region, 's3');
  const signature = hmacSha256(signingKey, stringToSign).toString('hex');

  const authorization =
    `AWS4-HMAC-SHA256 Credential=${config.accessKeyId}/${credentialScope}, ` +
    `SignedHeaders=${signedHeaders}, Signature=${signature}`;

  return {
    url,
    key: objectKey,
    headers: {
      Authorization: authorization,
      'Content-Type': 'application/x-sqlite3',
      'Content-Length': String(body.length),
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': amzDate,
    },
  };
}

export async function uploadBackupToS3(
  filePath: string,
  checksumSha256Hex?: string
): Promise<{
  attempted: boolean;
  ok: boolean;
  bucket?: string;
  key?: string;
  statusCode?: number;
  error?: string;
}> {
  const config = getS3BackupConfig();
  if (!config) {
    return { attempted: false, ok: false };
  }

  const body = fs.readFileSync(filePath);
  const fileName = path.basename(filePath);
  const req = buildS3PutRequest({ config, fileName, body, checksumSha256Hex });

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);
    const resp = await fetch(req.url, {
      method: 'PUT',
      headers: req.headers,
      body: new Uint8Array(body),
      signal: controller.signal,
    }).finally(() => clearTimeout(timer));

    if (!resp.ok) {
      const text = await resp.text().catch(() => '');
      return {
        attempted: true,
        ok: false,
        bucket: config.bucket,
        key: req.key,
        statusCode: resp.status,
        error: `HTTP ${resp.status}: ${text.slice(0, 200)}`,
      };
    }

    return {
      attempted: true,
      ok: true,
      bucket: config.bucket,
      key: req.key,
      statusCode: resp.status,
    };
  } catch (err: any) {
    return {
      attempted: true,
      ok: false,
      bucket: config.bucket,
      key: req.key,
      error: err?.message || 'S3 upload request failed',
    };
  }
}
