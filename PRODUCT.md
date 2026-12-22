# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Stack

Implementation choice based on the brief. React, Vite, Node and the TypeScript compiler run on a developer workstation.

## Users

Engineers reviewing a small repair need to check the cited line, inspect what changed and decide whether to write it. A reviewer should be able to challenge a stale citation and replay the decision offline. The desktop and mobile views must expose the same evidence. No credential is required to use the bundled repository.

## Constraints

Treat test execution and a source write as separate decisions. Keep the working tree intact until approval. Never imply that passing a finite suite proves correctness. Preserve exact source text and measured times in the review.
