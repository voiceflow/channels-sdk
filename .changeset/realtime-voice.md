---
"@voiceflow/channels-sdk": minor
---

Add public WebRTC voice and trusted-server entrypoints. Voice calls use a dedicated session contract, work without InterfaceKit, and keep provider and runtime credentials on the server.

Use the raw authorization header required by v4 session registration for legacy Voiceflow project keys (`VF.DM.*`), preserving Bearer authentication for service tokens.
