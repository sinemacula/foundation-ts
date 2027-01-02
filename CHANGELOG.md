# Changelog

## [0.7.0](https://github.com/sinemacula/foundation-ts/compare/v0.6.0...v0.7.0) (2027-01-02)


### ⚠ BREAKING CHANGES

* skip the refresh on a step-up challenge and accept the new access token ([#135](https://github.com/sinemacula/foundation-ts/issues/135))
* **http:** let kernels enable the GET retry and honour Retry-After ([#134](https://github.com/sinemacula/foundation-ts/issues/134))
* **http:** expose response headers from HttpClient and HttpError ([#133](https://github.com/sinemacula/foundation-ts/issues/133))
* **session:** let a session gateway type its pending sign-in details ([#132](https://github.com/sinemacula/foundation-ts/issues/132))
* **session:** report missing refresh cookies through gateway reasons ([#131](https://github.com/sinemacula/foundation-ts/issues/131))
* **query:** report whether a length-aware total is capped ([#128](https://github.com/sinemacula/foundation-ts/issues/128))

### Features

* **http:** expose response headers from HttpClient and HttpError ([#133](https://github.com/sinemacula/foundation-ts/issues/133)) ([3ad0c71](https://github.com/sinemacula/foundation-ts/commit/3ad0c7186ea91c45994d3222f3b97cb2ed459991))
* **http:** let kernels enable the GET retry and honour Retry-After ([#134](https://github.com/sinemacula/foundation-ts/issues/134)) ([463f746](https://github.com/sinemacula/foundation-ts/commit/463f7460984a130828029f566953ad18f08517b7))
* **http:** send the active locale as Accept-Language ([#129](https://github.com/sinemacula/foundation-ts/issues/129)) ([e640990](https://github.com/sinemacula/foundation-ts/commit/e64099031c3bcf6169f7782cdbc62de034e4f37e))
* **query:** export the resource path builder ([#130](https://github.com/sinemacula/foundation-ts/issues/130)) ([30566df](https://github.com/sinemacula/foundation-ts/commit/30566df2a7e9c05a3e4e04ca55df1ef9975d337a))
* **session:** let a session gateway return details with a completed sign-in ([#140](https://github.com/sinemacula/foundation-ts/issues/140)) ([cef03e7](https://github.com/sinemacula/foundation-ts/commit/cef03e7136e8ccdd66d6544e2ffcc8467e6e2d14))
* **session:** let a session gateway type its pending sign-in details ([#132](https://github.com/sinemacula/foundation-ts/issues/132)) ([52876f5](https://github.com/sinemacula/foundation-ts/commit/52876f52d72a016c4685bdd0e0836ab9fbfab5d4))
* **session:** let a session switch to another of the person's accounts ([#149](https://github.com/sinemacula/foundation-ts/issues/149)) ([866d8b0](https://github.com/sinemacula/foundation-ts/commit/866d8b0721816d20fdea2ff6c294450e128b202f))
* skip the refresh on a step-up challenge and accept the new access token ([#135](https://github.com/sinemacula/foundation-ts/issues/135)) ([d3c0466](https://github.com/sinemacula/foundation-ts/commit/d3c0466acc76cd6077e159bbd06f9b0c37e06d6f))


### Bug Fixes

* **query:** report whether a length-aware total is capped ([#128](https://github.com/sinemacula/foundation-ts/issues/128)) ([9567d5a](https://github.com/sinemacula/foundation-ts/commit/9567d5aa16ee0d20e41e99def8656a8d121cc162))
* **session:** apply a hydration queued behind one that replaced the session ([#141](https://github.com/sinemacula/foundation-ts/issues/141)) ([d97cd23](https://github.com/sinemacula/foundation-ts/commit/d97cd23b0ee69053090bb6f97c26742bf0a1b59a))
* **session:** hold the exchange lock until the sign-out that overtook a refresh has settled ([#143](https://github.com/sinemacula/foundation-ts/issues/143)) ([e2df872](https://github.com/sinemacula/foundation-ts/commit/e2df872c949777f575213cb05d051d76f22aa014))
* **session:** persist a pair that could not be persisted only under the exchange lock ([#150](https://github.com/sinemacula/foundation-ts/issues/150)) ([1f3441e](https://github.com/sinemacula/foundation-ts/commit/1f3441e9d43a552c3a251b260f24eb482e0405ea))
* **session:** report missing refresh cookies through gateway reasons ([#131](https://github.com/sinemacula/foundation-ts/issues/131)) ([9ccaccb](https://github.com/sinemacula/foundation-ts/commit/9ccaccb7b34ff543642fdca5b13dede9cf6a9c74))
* **session:** stop a sign-out presenting a refresh token already spent ([#148](https://github.com/sinemacula/foundation-ts/issues/148)) ([b0fb4c5](https://github.com/sinemacula/foundation-ts/commit/b0fb4c5587bf27cdf5f77035c2916203c8ba4613))

## [0.6.0](https://github.com/sinemacula/foundation-ts/compare/v0.5.0...v0.6.0) (2026-12-30)


### Bug Fixes

* **deps:** take the minimatch release that fixes CVE-2026-162207 ([#114](https://github.com/sinemacula/foundation-ts/issues/114)) ([0df5ae8](https://github.com/sinemacula/foundation-ts/commit/0df5ae86634f99931cb8a6a5d160d2d2423b7ecf))

## [0.5.0](https://github.com/sinemacula/foundation-ts/compare/v0.4.0...v0.5.0) (2026-12-01)


### Features

* **i18n:** add format preferences and a numeric date codec ([#85](https://github.com/sinemacula/foundation-ts/issues/85)) ([17663af](https://github.com/sinemacula/foundation-ts/commit/17663af6e6cc95e599b094e8342bb2509608913e))

## [0.4.0](https://github.com/sinemacula/foundation-ts/compare/v0.3.0...v0.4.0) (2026-11-30)


### Features

* **i18n:** add a time-zone preference service ([#81](https://github.com/sinemacula/foundation-ts/issues/81)) ([f48c583](https://github.com/sinemacula/foundation-ts/commit/f48c583b4f7fe38e9268a5095cae7b4e82fb1237))

## [0.3.0](https://github.com/sinemacula/foundation-ts/compare/v0.2.0...v0.3.0) (2026-11-24)


### Features

* **session:** tell a refresh without its cookie apart from a refused credential ([#70](https://github.com/sinemacula/foundation-ts/issues/70)) ([ddad7c3](https://github.com/sinemacula/foundation-ts/commit/ddad7c37ea89c9da0d4f70497fa6e92650bd2fde))

## [0.2.0](https://github.com/sinemacula/foundation-ts/compare/v0.1.0...v0.2.0) (2026-11-23)


### Features

* **connectivity:** confirm offline and recovery with reachability probes ([#65](https://github.com/sinemacula/foundation-ts/issues/65)) ([8f05fbd](https://github.com/sinemacula/foundation-ts/commit/8f05fbd547c85872d1e00b179c3bb878d74c7802))

## 0.1.0 (2026-11-17)


### ⚠ BREAKING CHANGES

* hardening follow-ups across http, query, session and app wiring ([#50](https://github.com/sinemacula/foundation-ts/issues/50))
* deliver flag and colour-scheme changes from a snapshot ([#53](https://github.com/sinemacula/foundation-ts/issues/53))
* **realtime:** harden subscribers, reconnect backoff, frames and the realtime contract ([#49](https://github.com/sinemacula/foundation-ts/issues/49))
* **session:** harden redirects, cross-context exchanges and session lineage ([#48](https://github.com/sinemacula/foundation-ts/issues/48))
* **query:** keep filter scopes intact and harden query inputs ([#47](https://github.com/sinemacula/foundation-ts/issues/47))
* harden FetchHttpClient headers, URLs, timeouts, cancellation and 401 handling ([#45](https://github.com/sinemacula/foundation-ts/issues/45))
* align authorization, flags, page tracking and theme with their contracts ([#44](https://github.com/sinemacula/foundation-ts/issues/44))
* harden config typing, freezing, lookups and environment reading ([#43](https://github.com/sinemacula/foundation-ts/issues/43))
* make foundation load cleanly under React Native ([#38](https://github.com/sinemacula/foundation-ts/issues/38))
* sync the foundation with the API toolkit and authentication contracts ([#35](https://github.com/sinemacula/foundation-ts/issues/35))

### Features

* harden config typing, freezing, lookups and environment reading ([#43](https://github.com/sinemacula/foundation-ts/issues/43)) ([0cfe01b](https://github.com/sinemacula/foundation-ts/commit/0cfe01b30db13d2991545b0360f1cac4afcd0d4e))
* make foundation load cleanly under React Native ([#38](https://github.com/sinemacula/foundation-ts/issues/38)) ([c9bcc18](https://github.com/sinemacula/foundation-ts/commit/c9bcc1808957e436627870f2e55b99584109671d))
* **query:** keep filter scopes intact and harden query inputs ([#47](https://github.com/sinemacula/foundation-ts/issues/47)) ([a8370c7](https://github.com/sinemacula/foundation-ts/commit/a8370c764deb9fd9f6434553bf85c47c4f389bb3))
* **realtime:** harden subscribers, reconnect backoff, frames and the realtime contract ([#49](https://github.com/sinemacula/foundation-ts/issues/49)) ([e838b05](https://github.com/sinemacula/foundation-ts/commit/e838b05a37c7e2dae1da87342d9d6e91e6947937))
* **session:** persist the session through an atomic record store ([#52](https://github.com/sinemacula/foundation-ts/issues/52)) ([0b987ba](https://github.com/sinemacula/foundation-ts/commit/0b987ba921ced0bd3e5175fd7528ab89fc1f29a4))
* sync the foundation with the API toolkit and authentication contracts ([#35](https://github.com/sinemacula/foundation-ts/issues/35)) ([d2477ce](https://github.com/sinemacula/foundation-ts/commit/d2477ce18578e41401b91c8fdb16efa452729d89))
* the platform-agnostic foundation, extracted from the web kernel ([#1](https://github.com/sinemacula/foundation-ts/issues/1)) ([f1411da](https://github.com/sinemacula/foundation-ts/commit/f1411dac7c9503749bfeba2a4ecf0d3608100596))


### Bug Fixes

* align authorization, flags, page tracking and theme with their contracts ([#44](https://github.com/sinemacula/foundation-ts/issues/44)) ([647ad6c](https://github.com/sinemacula/foundation-ts/commit/647ad6c5883326e0e8cb2838ba922de6e44a8ccd))
* deliver flag and colour-scheme changes from a snapshot ([#53](https://github.com/sinemacula/foundation-ts/issues/53)) ([b45aa5d](https://github.com/sinemacula/foundation-ts/commit/b45aa5d811fa6d0cb95604646756b4342bb01c25))
* harden FetchHttpClient headers, URLs, timeouts, cancellation and 401 handling ([#45](https://github.com/sinemacula/foundation-ts/issues/45)) ([8382e6e](https://github.com/sinemacula/foundation-ts/commit/8382e6e2f73697d4fbd0ed0733854cbebda26002))
* hardening follow-ups across http, query, session and app wiring ([#50](https://github.com/sinemacula/foundation-ts/issues/50)) ([e9042d9](https://github.com/sinemacula/foundation-ts/commit/e9042d913ce584bc66ea17cf98fade20f5b90af1))
* load the project Biome config under the shared qlty source ([#36](https://github.com/sinemacula/foundation-ts/issues/36)) ([b6da4ea](https://github.com/sinemacula/foundation-ts/commit/b6da4ea3be5a318bd1869c36e0827758a83325a2))
* **session:** harden redirects, cross-context exchanges and session lineage ([#48](https://github.com/sinemacula/foundation-ts/issues/48)) ([8ebecf5](https://github.com/sinemacula/foundation-ts/commit/8ebecf5b927d5db4310c3674e69de3c23b1a1f10))
