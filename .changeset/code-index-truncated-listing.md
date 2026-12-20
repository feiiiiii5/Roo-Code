---
"roo-cline": patch
---

Codebase indexing no longer removes indexed files that were left out of a truncated file listing. When a workspace has more files than the indexing listing limit (50,000), each scan listed a different subset and removed the rest from the index and cache, keeping CPU and disk busy indefinitely. Files that the scan listed but found deleted are still removed.
