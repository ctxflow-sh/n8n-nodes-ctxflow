# Contributing

Thank you for your interest in the ctxflow node for n8n.

- **Small fixes**: open a pull request directly.
- **New operations or fields**: open an issue first and describe the problem.
- **Security issues**: follow [SECURITY.md](SECURITY.md), never a public issue.

Everyone who takes part follows the
[Code of Conduct](https://github.com/ctxflow-sh/.github/blob/main/CODE_OF_CONDUCT.md).

## Set up and check your change

```sh
npm ci
npm run dev        # n8n with the node, reloads on change
npm run typecheck && npm run lint && npm run build
```

The end to end tests run a real n8n and a real ctxflow, with no Docker:
[tests/README.md](tests/README.md). CI runs them on every pull request.

- A fix comes with a test that fails without it.
- The node has no runtime dependencies: n8n does not verify nodes that have them.
- Do not change the version: the release tag sets it.

## Pull requests

Create a branch from `staging` and open the pull request against `staging`. `main` only receives
releases. Keep one topic per pull request, in English, and say how you checked it.

Your contribution is licensed under the [MIT License](LICENSE) of this repository.
