---
'@tsdmarc/opensearch': patch
---

A host URL that can't be parsed now fails with `Could not parse URL` and the credentials masked, instead of an error that could quote the password. Failure samples no longer include a header without a name, which OpenSearch rejects.
