/**
 * The capture credential issuer: short-lived S3 credentials that reach exactly
 * one device's folder.
 *
 *   read/write/delete  <bucket>/<prefix>/<device_id>/*  (the engine probes with
 *               PUT, HEAD, DELETE and removes a forgotten range's objects itself)
 *   read        <bucket>/<prefix>/policy.json
 *   list        <bucket> with s3:prefix <prefix>/<device_id>/*  (so a missing key
 *               answers 404, not 403 — learnings 2026-09-14)
 *
 * Platinum grants the device prefix plus an exact policy read. AWS and
 * MinIO use STS AssumeRole with an inline session policy. On AWS
 * the effective permission is the intersection of the device role's policy and
 * the session policy; MinIO enforces the session policy the same way.
 */
import { AssumeRoleCommand, STSClient } from '@aws-sdk/client-sts';
import { config } from '../config';
import { isUuid } from '../shared/validate';
import { z } from 'zod';
import { captureRegion, captureStore, deviceEndpoint, PLATINUM_CAPTURE_ENDPOINT, usesPlatinumCapture } from './store';

export interface CaptureCredentials {
  endpoint: string;
  bucket: string;
  region: string;
  prefix: string;
  device_id: string;
  access_key_id: string;
  secret_access_key: string;
  /** Omitted for static-key stores (the device uses the pair without a token). */
  session_token?: string | null;
  expires_at_ms: number;
  /** Path-style URLs (MinIO and most self-hosted S3); false on AWS. */
  path_style: boolean;
}

export interface CaptureCredentialIssuer {
  issue(scope: { prefix: string; deviceId: string }): Promise<CaptureCredentials>;
}

/** The session policy for one device. Exported for its unit test. */
export function deviceSessionPolicy(bucket: string, prefix: string, deviceId: string) {
  const folder = `${prefix}/${deviceId}`;
  return {
    Version: '2012-10-17',
    Statement: [
      {
        Sid: 'DeviceFolder',
        Effect: 'Allow',
        Action: ['s3:PutObject', 's3:GetObject', 's3:DeleteObject', 's3:AbortMultipartUpload', 's3:ListMultipartUploadParts'],
        Resource: [`arn:aws:s3:::${bucket}/${folder}/*`],
      },
      {
        // The account policy is the only policy: a device never writes one of its own.
        Sid: 'NoDevicePolicy',
        Effect: 'Deny',
        Action: ['s3:PutObject', 's3:DeleteObject'],
        Resource: [`arn:aws:s3:::${bucket}/${folder}/policy.json`],
      },
      {
        Sid: 'AccountPolicy',
        Effect: 'Allow',
        Action: ['s3:GetObject'],
        Resource: [`arn:aws:s3:::${bucket}/${prefix}/policy.json`],
      },
      {
        Sid: 'ListDeviceFolder',
        Effect: 'Allow',
        Action: ['s3:ListBucket'],
        Resource: [`arn:aws:s3:::${bucket}`],
        Condition: { StringLike: { 's3:prefix': [`${folder}/*`] } },
      },
    ],
  };
}

let stsClient: STSClient | null = null;
function sts(): STSClient {
  if (stsClient) return stsClient;
  const endpoint = (config.KORTIX_CAPTURE_STS_ENDPOINT ?? '').trim();
  const accessKeyId = (config.KORTIX_CAPTURE_S3_ACCESS_KEY_ID ?? '').trim();
  const secretAccessKey = (config.KORTIX_CAPTURE_S3_SECRET_ACCESS_KEY ?? '').trim();
  stsClient = new STSClient({
    region: captureRegion(),
    ...(endpoint ? { endpoint } : {}),
    // The explicit pair is the S3-compatible store's (MinIO). On AWS it is unset
    // and the SDK default chain resolves the ECS task role.
    ...(accessKeyId && secretAccessKey ? { credentials: { accessKeyId, secretAccessKey } } : {}),
  });
  return stsClient;
}

const stsIssuer: CaptureCredentialIssuer = {
  async issue({ prefix, deviceId }) {
    const bucket = captureStore.bucket;
    const out = await sts().send(
      new AssumeRoleCommand({
        RoleArn: config.KORTIX_CAPTURE_STS_ROLE_ARN!,
        RoleSessionName: `capture-${deviceId.replace(/-/g, '').slice(0, 32)}`,
        // One hour, STS's longest for a role session without a raised maximum.
        DurationSeconds: 3600,
        Policy: JSON.stringify(deviceSessionPolicy(bucket, prefix, deviceId)),
      }),
    );
    const creds = out.Credentials;
    if (!creds?.AccessKeyId || !creds.SecretAccessKey || !creds.SessionToken || !creds.Expiration) {
      throw new Error('STS AssumeRole returned no credentials');
    }
    return {
      endpoint: deviceEndpoint(),
      bucket,
      region: captureRegion(),
      prefix,
      device_id: deviceId,
      access_key_id: creds.AccessKeyId,
      secret_access_key: creds.SecretAccessKey,
      session_token: creds.SessionToken,
      expires_at_ms: creds.Expiration.getTime(),
      path_style: config.KORTIX_CAPTURE_S3_FORCE_PATH_STYLE,
    };
  },
};

const platinumIssuer: CaptureCredentialIssuer = {
  async issue({ prefix, deviceId }) {
    if (!prefix.startsWith('orgs/') || !isUuid(prefix.slice(5)) || !isUuid(deviceId)) throw new Error('Invalid Capture device scope');
    const bucket = captureStore.bucket;
    const folder = `${prefix}/${deviceId}/`;
    const accountPolicy = `${prefix}/policy.json`;
    const devicePolicy = `${folder}policy.json`;
    const now = Date.now();
    const response = await fetch('https://api.platinum.dev/v1/volumes/s3-credentials', {
      method: 'POST',
      headers: { authorization: `Bearer ${config.KORTIX_CAPTURE_PLATINUM_API_KEY.trim()}`, 'content-type': 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
      body: JSON.stringify({
        volume: bucket,
        prefix: folder,
        access: 'read-write',
        ttl_seconds: 3600,
        read_only_keys: [accountPolicy, devicePolicy],
      }),
    });
    if (!response.ok) throw new Error(`Capture credential issue failed (HTTP ${response.status})`);
    // Never forward a basic prefix grant from an older controller. It would
    // allow the device to replace its policy. Never log response contents.
    const result = z.object({
      access_key_id: z.string().startsWith('PTV2'),
      secret_access_key: z.string().min(1),
      volume_id: z.literal(bucket),
      prefix: z.literal(folder),
      access: z.literal('read-write'),
      read_only_keys: z.tuple([z.literal(accountPolicy), z.literal(devicePolicy)]),
      expires_at: z.string().datetime(),
    }).safeParse(await response.json().catch(() => null));
    if (!result.success) throw new Error('Scoped Capture credentials unavailable');
    const expiry = Date.parse(result.data.expires_at);
    if (expiry <= Date.now() + 300_000 || expiry > now + 3_660_000) throw new Error('Unexpected Capture credential expiry');
    return {
      endpoint: PLATINUM_CAPTURE_ENDPOINT,
      bucket,
      region: 'auto',
      path_style: true,
      prefix,
      device_id: deviceId,
      session_token: null,
      access_key_id: result.data.access_key_id,
      secret_access_key: result.data.secret_access_key,
      expires_at_ms: expiry,
    };
  },
};

/** The configured issuer, or null when this deployment issues no capture credentials. */
export function captureCredentialIssuer(): CaptureCredentialIssuer | null {
  if (usesPlatinumCapture()) return platinumIssuer;
  if (!captureStore.configured || !(config.KORTIX_CAPTURE_STS_ROLE_ARN ?? '').trim()) return null;
  return stsIssuer;
}
