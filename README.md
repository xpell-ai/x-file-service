# @xpell/file-service

Version **2.1.0** aligns File Service with the coordinated Xpell SDK release.
The `file-service` and `file-client` skills report the package version.
Serialized `xpell-file-ref` objects continue to use protocol version 1.
See the [changelog](./CHANGELOG.md) and [MIT license](./LICENSE).

File Service stores files under `<work_folder>/files`, manages metadata by
application and environment, and cleans up expired temporary files. It provides
authenticated upload slots, one-time multipart HTTP uploads, a browser-side
`file-client`, and a trusted server-only resolver.

## Module

Runtime module ID:

```text
file-service
```

Server factory:

```ts
import { createFileServiceModule } from "@xpell/file-service/server";

const file_service = createFileServiceModule({
  _work_folder: "./work"
});
```

Browser client factory:

```ts
import { createFileClientModule } from "@xpell/file-service/client";

const file_client = createFileClientModule({
  _send_xcmd: (xcmd) => Wormholes.sendXcmd(xcmd)
});
```

## Default media policy

Scopes without a registered policy accept JPEG, PNG, WebP, MP4, CSV, and PDF.
The default upload cap is 10 MiB. The MP4 validator accepts one silent,
progressive, 8-bit 4:2:0 H.264 (`avc1`) video track in a self-contained,
non-fragmented file. It checks codec headers, dimensions, and decode and
presentation timelines. It caps duration at 120 seconds and the decode rate at
120 frames per second. Visible frames are limited to 1920 pixels on either
side and 2,073,600 pixels in area. Standard coded-frame padding is allowed up
to 8,160 blocks. The profile requires square pixels and an unscaled track and
supports at most one normal-rate presentation edit.

## Application-configured media policy

Trusted server composition can register an `XpellMediaPolicy` for a specific
application and environment on the File Service instance already owned by
XNode. Register it before admitting requests for that scope. The first policy
is immutable for the lifetime of that instance. Upload commands supply a
filename, MIME type and byte size. They cannot supply or change the policy.

The policy defines accepted image MIME types, bytes and pixels. For video it
defines accepted MP4 or QuickTime MIME types, video and audio codecs, bytes,
long and short sides, duration and frame rate. The limits apply at upload
admission and again when bytes are stored. The multipart route checks the
token before buffering the request and limits the body to the declared file
size plus bounded framing overhead. In-flight uploads have a shared body
memory budget. A slot is consumed once.

An application can opt into bounded H.264 or HEVC video in self-contained MP4
or QuickTime, including fragmented movies, with AAC audio or silent video
according to its policy. For example, long- and short-side limits of 3840 and
2160 pixels can admit UHD video in either orientation when the file meets the
other configured limits. Validation checks JPEG, PNG, and WebP image envelopes
and checks video sample references, dimensions, track timing, and codec headers.
It does not decode the media payloads. Playback depends on the serving
application and available browser and system codecs.

The browser client can pass `_accepted_mime_types` to match the application's
server policy. Other scopes continue to use the default policy.

## Public Ops

- `get-capabilities`
- `create-upload`
- `get-metadata`
- `delete`
- `promote`

Public ops return only JSON-safe file refs and metadata. They never return absolute local paths.

`create-upload` returns a short-lived upload slot:

```ts
const response = await _x.execute({
  _module: "file-service",
  _op: "create-upload",
  _params: {
    _app_id: "pc-10",
    _env: "default",
    _scope: "temp",
    _filename: "yogurt.jpg",
    _mime_type: "image/jpeg",
    _size_bytes: 123456
  }
});
```

The client then posts `multipart/form-data` to the returned `_url`, with the file part named `file` and the returned `X-Xpell-Upload-Token` header. A successful upload returns:

```json
{
  "_ok": true,
  "_result": {
    "file_ref": {
      "_type": "xpell-file-ref",
      "_version": 1
    }
  }
}
```

## Browser Client

Runtime module ID:

```text
file-client
```

`file-client` keeps the command surface JSON-safe by using browser-local file handles:

```ts
const handle = file_client.registerFile(file);

await _x.execute({
  _module: "file-client",
  _op: "upload",
  _params: {
    _app_id: "pc-10",
    _env: "default",
    _scope: "temp",
    _file_handle: handle
  }
});
```

For app code that already has a selected browser `File`, the helper API is shorter:

```ts
await file_client.uploadFile({
  _app_id: "pc-10",
  _env: "default",
  _scope: "temp",
  _file: file
});
```

Browser `File` objects, upload tokens, and raw bytes are not sent through `_x.execute`.

## Trusted Server Resolution

Server modules that consume files should call the loaded module directly:

```ts
const resolved = await fileService.resolveTrusted(image_ref, {
  _app_id: "pc-10",
  _env: "default",
  _accepted_mime_types: ["image/jpeg", "image/png", "image/webp"],
  _max_size_bytes: 10000000
});
```

The returned resolved file includes the server-only local path and read-stream factory. Do not return it across client or MCP boundaries.
