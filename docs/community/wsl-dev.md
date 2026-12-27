# WSL 原生开发环境（不使用 Docker）

使用启用了 systemd 的 Ubuntu WSL 2、JDK 21、Maven、Node.js 22+、npm、curl 和 OpenSSL。依赖仅为 WSL 内的 MySQL 8 和 Redis 7；请让两者只监听本机。以下命令从仓库根目录执行。

## 首次初始化

```bash
sudo apt-get update
sudo apt-get install -y mysql-server redis-server
sudo systemctl start mysql redis-server
redis-server --version
```

Ubuntu 22.04 自带的 Redis 6.0 不支持任务恢复使用的 `XAUTOCLAIM`。若版本过旧，请先按 [Redis 官方 APT 指南](https://redis.io/docs/latest/operate/oss_and_stack/install/install-stack/apt/) 安装 Redis 7。

下面的命令创建独立开发库和账号，不复用已有数据库。成功后不要重复初始化；请保留权限为 `0600` 的环境文件，其中的主密钥用于读取数据库里的加密配置。

```bash
(
  set -eu
  umask 077
  config="$HOME/.config/autowonder/wsl-dev.env"
  mkdir -p "$(dirname "$config")"
  if [ -e "$config" ]; then
    printf '已初始化：%s\n' "$config"
    exit 0
  fi
  db_pass="$(openssl rand -hex 24)"
  sudo mysql --protocol=socket <<SQL
CREATE DATABASE autowonder_wsl_dev CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;
CREATE USER 'autowonder_wsl_dev'@'127.0.0.1' IDENTIFIED BY '$db_pass';
GRANT ALL PRIVILEGES ON autowonder_wsl_dev.* TO 'autowonder_wsl_dev'@'127.0.0.1';
SQL
  sudo mysql --protocol=socket autowonder_wsl_dev < docs/autowonder-schema.sql
  printf '%s\n' \
    "export SPRING_DATASOURCE_URL='jdbc:mysql://127.0.0.1:3306/autowonder_wsl_dev?useSSL=false&allowPublicKeyRetrieval=true&serverTimezone=Asia/Shanghai'" \
    'export SPRING_DATASOURCE_USERNAME=autowonder_wsl_dev' \
    "export SPRING_DATASOURCE_PASSWORD=$db_pass" \
    "export AUTOWONDER_SECRET_MASTER_KEY=$(openssl rand -base64 32)" \
    "export AUTOWONDER_JWT_SECRET=$(openssl rand -base64 48)" \
    'export REDIS_HOST=127.0.0.1 REDIS_PORT=6379 REDIS_DATABASE=11' > "$config"
)
```

如果初始化中止并已创建了库或账号，先检查该开发库的状态，不要通过删除现有数据库重试。

## 每次启动

```bash
source "$HOME/.config/autowonder/wsl-dev.env"
./e2e-tests/verify.sh --dev --project-root "$(pwd -P)"
```

从 Windows 浏览器打开 <http://127.0.0.1:3000/register>，第一个注册用户会成为管理员。Vite 提供前端热更新并将 API 请求转发到 `127.0.0.1:7001`；修改 Java 后重启上述命令。按 `Ctrl+C` 停止 Spring Boot 和 Vite，不会停止 MySQL 或 Redis。首次启动需要下载依赖和编译；后续启动会复用依赖。

业务数据保留在 MySQL 中。`--dev` 将附件、任务包和产物保存在 `~/.local/share/autowonder/wsl-dev/objects`，可以用 `LOCAL_OBJECT_STORAGE_DIRECTORY` 指定专用私有目录。重启后文件保留，临时链接需要重新获取。备份时同时保留开发库、配置文件和对象目录。不同数据库不要共用对象目录。不要对外暴露这两个开发端口。此模式不执行社区发行验收。
