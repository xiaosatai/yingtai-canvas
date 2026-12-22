# 映台画布 · Linux x86_64 离线部署

适用于常见 Intel / AMD 64 位服务器，例如 Debian 12、Ubuntu 22.04 或 24.04。要求 Linux 内核 4.18+、glibc 2.28+、libstdc++ 及 SSE4.2。不是 ARM、Alpine 或旧版 CentOS 7 安装包。建议至少 4 GB 内存，留足素材和备份空间。

包内已提供网页、服务、Node.js 24、SQLite、Sharp / libvips、FFmpeg 与 FFprobe。不需要图形桌面、Docker、npm 或在线安装脚本。系统需有标准 shell、grep、tar 和 gzip。首次安装是新站点，不会自动迁移其他电脑的数据。

## 1. 解压和启动

使用**普通用户**登录服务器，先把本次的一个 tar.gz 和同名 .sha256 放入该用户的空目录。以下命令从这个目录执行，首次部署要求 `~/yingtai-canvas` 不存在。不要把两个版本解压到同一个目录。

```sh
sha256sum -c yingtai-canvas-linux-x86_64-*.tar.gz.sha256
tar -xzf yingtai-canvas-linux-x86_64-*.tar.gz -C "$HOME"
cd "$HOME/yingtai-canvas"
./yingtai check
./yingtai start
```

仅在摘要匹配、自检通过时继续。自检使用临时数据库与合成短片，不调用在线模型。启动时输入新的画布管理员账号和两次密码，密码不回显，不是系统密码。浏览器打开后点账户登录。新站自助注册默认关闭；可在「设置 → 管理」创建成员、配置共享模型。模型与对象存储由管理员另行配置，可能产生费用。

默认只监听本机 `127.0.0.1:17425`，不修改防火墙。若在远程服务器启动，在自己电脑的另一个终端执行 SSH 转发（替换账号与主机名）：

```sh
ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:17425:127.0.0.1:17425 user@your-server
```

在自己电脑的浏览器打开 <http://127.0.0.1:17425/>。服务会校验请求的主机和端口，两端都要用 17425；若本机已经运行画布，请先保存并停止本机实例。保持转发窗口打开。服务器本机可直接访问同一地址。停服前等画板保存、生成和清理完成，再在服务窗口按 Ctrl+C。

## 2. 团队与视频

- `./yingtai lan` 可在停掉原窗口后选一块可信私网网卡，终端显示同一子网的访问地址。回车不共享。HTTP 不加密，不适合传输密钥或敏感资料。不要直接向公网映射画布端口。
- 设置 → 管理 → 视频参考图：可选已验证的私有对象存储或公司 HTTPS 入口；无配置时手填。使用独立 TLS 站点的同机反代可参考随包的 `relay.nginx.conf.example`。一体包只用 17425，反代必须将 Host 设为 `127.0.0.1:17425`。只放行临时 JPEG，不要公开整站。模型仍须能够访问此 HTTPS 地址。
- 正式多人站点如需完整 HTTPS 域名、可信代理或自定义数据位置，请使用源码部署方式。不要套用开发版 4311 端口到此一体包。

## 3. 可选：作为 systemd 用户服务运行

先完成交互式初始化并停止画布，确保安装路径为 `~/yingtai-canvas`。以下只创建当前用户的服务，默认仅本机访问。已有同名服务时先备份并手动合并，不能直接覆盖。

```sh
cd "$HOME/yingtai-canvas"
mkdir -p "$HOME/.config/systemd/user"
cp -n yingtai.service.example "$HOME/.config/systemd/user/yingtai.service"
systemctl --user daemon-reload
systemctl --user enable --now yingtai.service
systemctl --user status yingtai.service
```

查看日志：`journalctl --user -u yingtai.service -n 50`。停止并取消自启：`systemctl --user disable --now yingtai.service`。默认随用户登录启动，不保证注销后常驻；需要无人登录自动运行时，请管理员按公司策略为该专用账号启用 lingering。若系统不允许无特权命名空间而服务提示 NAMESPACE 错误，请网管核对 PrivateTmp 策略。

## 4. 备份、恢复与更新

- 数据目录：`~/.local/share/yingtai/data`。同一台机器使用同一个 Linux 用户账号。不要把该目录放入 Git 仓库。
- 先停止服务（systemd 用 `systemctl --user stop yingtai.service`），再执行 `./yingtai backup`。归档保存在 `~/.local/share/yingtai/backups`。含账号、图片、数据库和密钥，未加密，请另存到加密磁盘。远端对象必须单独备份。
- 升级时停机备份，将原程序目录另存，再解压新版本并运行自检，确认正常后启动。勿合并程序目录。回退时用同一时间点的程序及整份数据。
- 恢复或从其他平台迁入：两端先停机，保留原目录。将同一份完整数据目录置于上述 `data`，确保 `studio.sqlite` 与匹配的 `channel.key` 直接位于其中，权限仅向运行用户开放。勿覆盖已有站点、混用密钥或同时启动两端。

如果出现 Permission denied，请检查磁盘是否为 noexec、是否使用 `tar -xzf` 解压；`GLIBC` 或 `GLIBCXX` 报错请更换兼容发行版，不要替换系统动态库。提示端口占用时先检查已有服务，勿直接终止未知进程。
