# vendor/dsh · 冻结的 DSH 产物

本目录冻结 `@deepseek-ai/dsh@0.2.1-rc.2`（策略见 `docs/15-DSH依赖策略.md`、`docs/adr/0005-freeze-dsh-and-couple.md`）。

| 文件 | 用途 |
|---|---|
| `deepseek-ai-dsh-0.2.1-rc.2.tgz` | `npm pack` 产出的原始 tarball |
| `SHA256SUMS` | tarball 校验值，镜像构建前强制校验 |
| `resolved-tree.txt` | 冻结当次解析出的完整依赖版本快照（含第三方范围解析结果），用于重建比对 |
| `README.md` | 本文件 |

## 校验

```bash
cd core/vendor/dsh
sha256sum -c SHA256SUMS
```

## 安装（镜像内使用）

```bash
npm install -g --no-fund --no-audit \
  --allow-scripts=@deepseek-ai/dsh-subprocess-local,koffi,node-pty,@google/genai,protobufjs \
  ./deepseek-ai-dsh-0.2.1-rc.2.tgz "pnpm@12.15.0"
dsh --version   # 必须等于 0.2.1-rc.2
```

## 冻结边界（重要）

- **dsh 主包本身**：由 tarball 提供，版本不可漂移，且 `0.2.1-rc.2` 在 registry 被撤下也不影响构建。
- **`@deepseek-ai/*` 传递依赖**：dsh 的 `package.json` 对它们全部使用精确版本（`0.2.1-rc.2`），因此同样不可漂移。
- **少数第三方依赖仍带范围**（如 `js-yaml ^4.3.2`、`commander ^15.0.0`、`@deepseek-ai/cordis ~4.0.5`）：构建时仍按 registry 解析。
  这正是 `resolved-tree.txt` 存在的原因——重建后与之 diff，可发现第三方版本漂移。
- 要升级为**完全离线**，需再补一步：把这些传递依赖的 tarball 也 vendored 进来（或用私有 registry 镜像）。当前未做，登记在 `docs/15` §8。

## 升级流程

1. `npm pack @deepseek-ai/dsh@<new> --pack-destination vendor/dsh`
2. 更新 `SHA256SUMS`、`resolved-tree.txt`、`services/dsh/Dockerfile` 的 `ARG DSH_VERSION`、`bundle/package.json` 的 `engines.dsh`
3. `pnpm run check` + 两个 profile 的 `--dump-config`
4. `docker compose build` 后跑 `docs/15` §4 的升级 checklist
5. 保留旧 tarball 一个版本，便于回滚
