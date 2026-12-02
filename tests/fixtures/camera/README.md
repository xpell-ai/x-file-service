# Synthetic camera-policy fixtures

All media here was generated from solid colors and synthetic tones. The files
contain no captured footage or user metadata. Package tests consume the checked-in
bytes and require no media encoders or decoders.

- `landscape-avc-aac.mp4` is 3840×2160 AVC with AAC.
- `portrait-hevc-hdr.mov` is 2160×3840 HEVC Main 10 with HLG and no audio.
- `camera-rotated.mov` contains 3840×2160 AVC, an AAC track and a 90° display
  transform. `camera-avc-aac.mov` is a second QuickTime AAC layout.
- `camera-hevc-120.mp4` is silent HEVC at 120 fps.
- `duration-120.mp4` and `duration-120-aac.mp4` have a 120-second presentation.
- `fragmented-avc-aac.mp4` contains the 4K AVC/AAC fixture in a self-contained
  movie with fragment sample tables.
- The four `rate-*-short-*.mp4` fixtures contain 61 one-tick AVC samples at
  exactly 120 or 121 fps. Both rates have classic and multi-fragment layouts.
- The three 8000×6000 images cover JPEG, PNG and lossless WebP.
- `dci.mp4`, `rate-121.mp4` and `pcm.mov` exceed a policy dimension, exceed the
  frame-rate limit or contain PCM audio.
