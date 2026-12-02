import type { XpellImageMimeTypeV1, XpellVideoMimeTypeV1 } from "./types.js";

export type XpellMediaPolicy = Readonly<{
  _image: Readonly<{
    _mime_types: readonly XpellImageMimeTypeV1[];
    _max_bytes: number;
    _max_pixels: number;
  }>;
  _video: Readonly<{
    _mime_types: readonly XpellVideoMimeTypeV1[];
    _video_codecs: readonly ("h264" | "hevc")[];
    _audio_codecs: readonly ("aac" | "none")[];
    _max_bytes: number;
    _max_long_side: number;
    _max_short_side: number;
    _max_seconds: number;
    _max_frame_rate: number;
  }>;
}>;

const typesByExtension = {
  jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp",
  mp4: "video/mp4", mov: "video/quicktime",
} as const;

export function mediaMimeFromFilename(filename: string) {
  const extension = /\.([a-z0-9]+)$/iu.exec(filename)?.[1]?.toLowerCase();
  return extension && Object.hasOwn(typesByExtension, extension)
    ? typesByExtension[extension as keyof typeof typesByExtension] : undefined;
}

export function mediaUploadLimit(policy: XpellMediaPolicy, mime: unknown): number | undefined {
  if (policy._image._mime_types.some(value => value === mime)) return policy._image._max_bytes;
  if (policy._video._mime_types.some(value => value === mime)) return policy._video._max_bytes;
}
