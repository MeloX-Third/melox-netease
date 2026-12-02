# MeloX 网易云音乐

访客试用插件提供公开歌单浏览、搜索和详情、公开专辑与歌手搜索及分页详情、官方歌曲榜单、访客推荐及新歌，以及歌曲搜索、YRC 逐字歌词与 LRC 回退和匿名播放解析。试听条目保留试听状态。媒体限定为清单内的 HTTPS 地址。支持在插件账号页导入自己账号的 `MUSIC_U` 值，并从网易云读取登录状态。账号权益播放、云盘、私信、一起听以及旧会话迁移仍待验收。真实设备与服务端联调尚未完成。

官方榜单和专辑详情需要支持 `maxResponseBytes` 的 MeloX 宿主。

使用 Node.js 执行 `node build.mjs` 生成 `dist/melox-netease-0.1.6.0.melox-plugin`。在 MeloX 的音乐源插件页导入。

插件源码使用 GPL-3.0-only。打包脚本的许可见 `BUILD-SCRIPT-LICENSE`。
