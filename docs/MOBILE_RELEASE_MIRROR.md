# 安卓更新备用下载

[RIIC-Mobile](https://github.com/LanceKrager233/RIIC-Mobile) 构建并签名安卓应用。[RIIC-Web](https://github.com/Closure-RIIC/RIIC-Web) 只提供已验签的备用下载。主站正式发布后，1.5.2 及以上客户端在 GitHub 不可用时可直接访问以下地址。

| 文件 | 地址 |
| --- | --- |
| 最新更新文件 | `/media/mobile/RIIC-Mobile.ui` |
| 指定版本安装包 | `/media/mobile/RIIC-Mobile-v1.5.2.apk`（以 1.5.2 为例） |

## 首次上线

按[主站发布流程](./PR_RELEASE_GUIDE.md)先验证开发环境，再发布到生产环境。同步随方舟站服务进程启动，使用该环境已有的可写持久化目录 `BETA_STORAGE_DIR`。这两个下载地址需要由方舟站应用处理。无需另装定时服务、安卓工具或提供 GitHub 令牌。不要同时启用独立的静态托管方案。

服务启动时先恢复本地通过验签的文件，随后立即查询[最新正式版](https://github.com/LanceKrager233/RIIC-Mobile/releases/latest)，以后每 10 分钟检查一次。进程需要能通过 HTTPS 访问 `github.com` 和 `release-assets.githubusercontent.com`。更新失败时保留已验证的版本，日志会标明失败步骤。首次同步尚未成功时，下载入口返回 503，网站其他功能仍可使用。

## 以后发版

在移动端仓库发布标签形如 `v1.5.3` 的最新正式版。版本号和安卓版本代码都要递增，同时上传同一次构建的 `RIIC-Mobile.ui` 和 `RIIC-Mobile-v1.5.3.apk`。无需为每个版本重新发布网站。只提交源码、打标签或发预发布版不会更新国内源。

主站限定下载来源，按[移动端 1.5.2 的构建方式](https://github.com/LanceKrager233/RIIC-Mobile/blob/v1.5.2/build.ps1)检查安卓签名、证书、包名、版本以及更新文件的签名和格式。只接受当前构建工具输出的单签名者 [v2](https://source.android.com/docs/security/features/apksigning/v2) 与 [v3](https://source.android.com/docs/security/features/apksigning/v3) 组合。更换签名证书、仓库或打包格式时需先审核兼容性。签名私钥只留在移动端构建环境。

每个通过验证的版本独立存放在 `mobile-updates` 子目录。两个文件一起发布，已发布的旧安装包继续可下载。同步不删除历史版本，磁盘占用随版本数增加。不要把存储目录映射到公开站点。公开接口仅允许按固定文件名读取，无法上传或触发同步。

## 验证

运行 `npm run test:mobile-mirror`，默认在临时目录下载 1.5.1、1.5.2 两组正式附件，约 40 MB。离线时可将 `RIIC_MOBILE_FIXTURES` 指向已有附件目录，按 `1.5.1/` 和 `1.5.2/` 分别放入两份原始附件。测试不访问生产主站。

上线后核对两个地址均直接返回 200，文件 SHA-256 与对应发布附件相同。检查更新文件不缓存、旧安装包仍能下载，临时目录和未知版本返回 404。可以在客户端「我的」页面点「检查更新」。手机检查时间与服务器同步时间各自独立。
