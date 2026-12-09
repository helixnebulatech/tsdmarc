# @tsdmarc/ipinfo-lite

## 1.1.0

### Minor Changes

- e7f69ca: Update the IPinfo Lite database to the copy parsedmarc ships after its 11.3.0 release (commit 8c7e5f5). Lookups may return newer country and AS data, for example a changed `as_name`.

## 1.0.0

### Major Changes

- a1c5fad: First release: a 1:1 TypeScript port of parsedmarc 11.2.1 and of the parts of mailsuite 2.3.4 it uses, for Node.js 24+, Bun and Deno.
