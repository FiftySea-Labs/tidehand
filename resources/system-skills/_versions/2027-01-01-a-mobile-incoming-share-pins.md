# Mobile incoming share deduplication and customizable pinned destinations

Updated the mobile OS incoming-share flow (`apps/mobile/app/+native-intent.ts`, `NativeShareIntentBridge`, and `apps/mobile/app/incoming-share.tsx`) to prevent duplicate share screens on iOS/Android, added rich media/file previews with per-item removal, and introduced per-host customizable pinned Projects and BOTs with ordering controls and multi-host switching.
