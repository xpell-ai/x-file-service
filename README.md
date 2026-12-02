# @xpell/file-service

## Supporting release candidate

Version **0.1.0** supports the coordinated Xpell 2.0.8 candidate. Target date:
**13 November 2026**; not published. See [CHANGELOG](./CHANGELOG.md) and
the [MIT license](./LICENSE). The package retains its independent version.

Canonical Xpell File Service V1 server module.

Phase 2B provides the shared `xpell-file-ref` V1 contract, a safe server-side file store under `<work_folder>/files`, image validation for JPEG/PNG/WebP, app/env-scoped metadata, temp cleanup, public metadata/delete/promote ops, authenticated upload-slot creation, one-time multipart HTTP upload, a browser-side `file-client`, and a trusted server-only resolver for consuming modules.

The default MP4 profile accepts a single progressive, 8-bit 4:2:0 H.264
(`avc1`) video track. Audio tracks, including AAC, and fragmented or externally
referenced media are outside this profile. File Service checks the H.264
parameter sets and picture headers, coded and visible dimensions, and the
decode and presentation timelines. It supports up to 120 seconds and visible
frames up to 1920 pixels on either side and 2,073,600 pixels in area. Coded
frames may include standard 16-pixel block padding within a limit of 8,160
blocks. Square pixels, an unscaled track and at most one normal-rate
presentation edit are supported. The profile caps the decode rate at 120
frames per second. The existing upload byte limit applies.


Phase 2B intentionally does not include download URLs, food-image-analyzer integration, XVibe changes, or XMCP changes.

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

## Application media policy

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

Opted-in camera validation checks still JPEG, PNG and WebP envelopes and
bounded H.264 or HEVC in self-contained MP4 or QuickTime movies, including
fragmented sample tables. Video checks cover local sample references,
dimensions, track timing and codec headers. Audio acceptance covers AAC and
silent files according to the configured policy. Validation does not decode
media payloads. Native playback is determined by the serving application and
the customer's browser and system codecs.

Scopes without a policy keep the default MIME admission and validation,
including the legacy byte cap and silent H.264 MP4 profile. A browser client
can pass `_accepted_mime_types` to reflect an opted-in app's server policy. Its
default accepted MIME types stay the same.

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
