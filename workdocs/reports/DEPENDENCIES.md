# Dependencies

## Dependency tree

`npm ls --omit=dev --all` for the release candidate (local versions):

```text
@decaf-ts/for-os@1.1.1
+-- @decaf-ts/db-decorators@1.0.0
| +-- @decaf-ts/decoration@1.0.0
| | `-- reflect-metadata@0.2.2
| +-- @decaf-ts/decorator-validation@1.26.1 deduped
| +-- @decaf-ts/injectable-decorators@1.23.0
| | +-- @decaf-ts/decoration@1.0.0 deduped
| | `-- @decaf-ts/decorator-validation@1.26.1 deduped
| `-- @decaf-ts/logging@1.0.0 deduped
+-- @decaf-ts/decorator-validation@1.26.1
| `-- @decaf-ts/decoration@1.0.0 deduped
+-- @decaf-ts/logging@1.0.0
| +-- UNMET OPTIONAL DEPENDENCY pino@^10.1.0
| +-- styled-string-builder@3.0.3
| +-- typed-object-accumulator@1.0.6
| | `-- user@0.0.0
| `-- UNMET OPTIONAL DEPENDENCY winston@^3.17.0
+-- commander@14.0.3
`-- zod@4.6.7
```

Direct production dependencies declared in `package.json`:

| Package | Range | Usage |
| :--- | :--- | :--- |
| `@decaf-ts/db-decorators` | `^1.0.0` | Model/repository decorators used by for-os models. |
| `@decaf-ts/decorator-validation` | `^1.26.1` | Validation decorators on for-os models. |
| `@decaf-ts/logging` | `^1.0.0` | Logging facade used across commands and the voice runtime. |
| `commander` | `^14.0.3` | `for-os` CLI argument parsing. |
| `zod` | `^4.3.6` | Schema validation for voice configuration and tool manifests. |

`pino` and `winston` are unmet optional peer/anchor dependencies of
`@decaf-ts/logging`; the package runs without them (they are not published as
required dependencies).

## Audit report

`npm audit --omit=dev --json` on the release candidate:

```json
{ "info": 0, "low": 0, "moderate": 0, "high": 0, "critical": 0, "total": 0 }
```

No known production vulnerabilities were reported. This is scanner evidence
from the local audit at release preparation, not an inference; the repository CI
also runs Snyk/Trivy workflows on the supply chain.
