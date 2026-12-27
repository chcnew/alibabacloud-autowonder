# AutoWonder 开发容器（Ubuntu 22.04）

这个镜像只提供 JDK 21、Maven、Node.js 22、npm 和 Git 等开发工具，不包含项目源码、数据库或密钥。以下命令从仓库根目录执行。

## 构建镜像

```bash
docker pull ubuntu:22.04
docker build -t autowonder-dev:ubuntu22.04 - < docs/community/docker-dev.Dockerfile
```

## 在 WSL 中启动开发环境

此用法要求 Docker Engine 与原生 MySQL、Redis 运行在同一个 WSL 发行版。先按 [WSL 原生开发指南](wsl-dev.md) 初始化开发库和 `wsl-dev.env`（已初始化则跳过），并确保 MySQL、Redis 正在运行。不需要启动其他项目的数据库容器。

```bash
docker run --rm -it --init --name autowonder-dev --network host \
  --mount "type=bind,src=$(pwd -P),dst=/workspace" \
  --mount "type=bind,src=$HOME/.config/autowonder/wsl-dev.env,dst=/run/autowonder-dev.env,readonly" \
  --mount type=volume,src=autowonder-dev-objects,dst=/root/.local/share/autowonder/wsl-dev/objects \
  --mount type=volume,src=autowonder-dev-maven,dst=/root/.m2 \
  --mount type=volume,src=autowonder-dev-node-modules,dst=/workspace/frontend/node_modules,volume-nocopy \
  --mount type=volume,src=autowonder-dev-target,dst=/workspace/target,volume-nocopy \
  autowonder-dev:ubuntu22.04 \
  bash -ec 'source /run/autowonder-dev.env; exec ./e2e-tests/verify.sh --dev --project-root /workspace'
```

启动后打开 <http://127.0.0.1:3000/register>。容器使用宿主网络访问 `127.0.0.1` 上的数据库和 Redis，所以不需要 `-p`，也不要同时运行原生前后端。容器从挂载的源码运行，编辑器仍可在宿主机上使用；容器默认以 root 运行，从容器写入仓库的新文件在宿主机上也会归 root 所有。

按 `Ctrl+C` 或运行 `docker stop autowonder-dev` 停止。容器退出后自动删除，但 Maven 依赖、`node_modules` 和 `target` 的命名卷保留，下次可直接用同一条命令启动。业务数据仍保存在 WSL 的 MySQL 中；附件和产物保留在 `autowonder-dev-objects` 命名卷中。它与 WSL 原生对象目录相互独立；切换运行方式并使用同一开发库时，需同步对象文件并确保目标用户具有读写权限。此镜像不用于发行验收。
