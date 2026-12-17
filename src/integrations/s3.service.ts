import fs from 'fs'
import path from 'path'
import { pipeline } from 'stream/promises'
import type { Readable } from 'stream'
import {
  GetObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3'
import { Upload } from '@aws-sdk/lib-storage'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'
import { env } from '../config'

/**
 * S3 storage for uploads + outputs.
 * Credentials come automatically from the EC2 IAM role (no keys in .env).
 * Bucket stays private; files are served via short-lived signed URLs.
 */
let client: S3Client | null = null

function s3() {
  if (!client) client = new S3Client({ region: env.AWS_REGION })
  return client
}

export function isS3Enabled() {
  return Boolean(env.S3_BUCKET)
}

/** Stable app URL that redirects to a fresh signed S3 URL. */
export function mediaUrl(key: string) {
  return `${env.PUBLIC_API_URL}/api/media/${key}`
}

export async function uploadFileToS3(input: {
  localPath: string
  key: string
  contentType?: string
}) {
  const upload = new Upload({
    client: s3(),
    params: {
      Bucket: env.S3_BUCKET,
      Key: input.key,
      Body: fs.createReadStream(input.localPath),
      ContentType: input.contentType ?? 'video/mp4',
    },
    queueSize: 2, // low memory on small servers
    partSize: 8 * 1024 * 1024,
  })
  await upload.done()
  return { key: input.key, url: mediaUrl(input.key) }
}

export async function downloadFromS3(key: string, localPath: string) {
  fs.mkdirSync(path.dirname(localPath), { recursive: true })
  const res = await s3().send(
    new GetObjectCommand({ Bucket: env.S3_BUCKET, Key: key }),
  )
  if (!res.Body) throw new Error(`S3 object empty: ${key}`)
  await pipeline(res.Body as Readable, fs.createWriteStream(localPath))
  return localPath
}

export async function signedS3Url(
  key: string,
  expiresIn = 3600,
  contentDisposition?: string,
) {
  return getSignedUrl(
    s3(),
    new GetObjectCommand({
      Bucket: env.S3_BUCKET,
      Key: key,
      ResponseContentDisposition: contentDisposition,
    }),
    { expiresIn },
  )
}

/** Make sure the source video exists on disk for FFmpeg (pull from S3 if not). */
export async function ensureLocalFile(localPath: string, s3Key?: string | null) {
  if (fs.existsSync(localPath)) return localPath
  if (!s3Key || !isS3Enabled()) {
    throw new Error('Source upload file not found on disk.')
  }
  return downloadFromS3(s3Key, localPath)
}

export function removeLocal(...paths: (string | undefined | null)[]) {
  for (const p of paths) {
    if (!p) continue
    try {
      fs.unlinkSync(p)
    } catch {
      /* ignore */
    }
  }
}
