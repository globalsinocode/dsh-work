# Android 内部分发

移动端方案（[android-app-plan.md](android-app-plan.md)）中“受控下载页”和“应用内自更新”的实现。不上架应用商店。

## 流程

1. 在 GitHub Actions 手动运行 **Android release**（`.github/workflows/android-release.yml`），填版本号 `X.Y.Z`、更新说明，可选“强制更新”。
2. 工作流从 `main` 跑单元测试和 lint，用仓库机密里的固定 keystore 签名构建 APK，用 `apksigner` 验签，然后发布 GitHub **预发布** `android-vX.Y.Z`，附件为 `dsh-work-android-X.Y.Z.apk` 和 `android-release.json`（版本号、最低可用版本、SHA-256、大小、说明）。预发布不会成为“最新发布”，不影响 Mac mini 的服务端发布监视器。
3. 服务端启动时和之后每 15 分钟匿名查询 GitHub 发布列表，只接受由 `github-actions[bot]` 发布、非草稿、tag 与清单版本一致的版本；下载 APK 时校验大小和 SHA-256，存到 `${DSH_WORK_DATA_ROOT}/mobile-app/android/`（保留新版和上一版）。手机不直接访问 GitHub。
4. 员工获取：
   - 员工端头像菜单 **下载手机 App**，或直接打开 `https://<员工端地址>/app/android`。页面不需要登录；电脑上显示二维码，手机浏览器扫码后下载安装。
   - 已安装的 App：正式包启动和回到前台时自动检查（至少间隔 6 小时），“我”页面可以手动“检查更新”。下载到 App 缓存目录，校验 SHA-256 后交给系统安装器；第一次需要员工允许 dsh-work“安装未知应用”。
5. 强制更新：勾选后，低于本版本的 App 会看到不能关闭的更新提示。门槛会继承到之后的版本，直到再次勾选更高的版本。

接口（无需登录，`server/src/http/mobile-app-routes.ts`）：

- `GET /auth/workbench/mobile-app/android`：`{ available: false }`，或 `{ available: true, versionCode, versionName, minSupportedVersionCode, releaseNotes, publishedAt, size, sha256, downloadPath }`。
- `GET /auth/workbench/mobile-app/android/<apkFile>`：只提供当前清单登记的 APK。

版本号规则：`versionCode = X * 1000000 + Y * 1000 + Z`，每次发布必须比上一版大（工作流会检查）。`android.yml` 只产出 debug 包（包名 `work.dsh.mobile.debug`，每次签名不同，仅测试用），不再产出 release 包。

## 一次性准备（需要仓库管理员操作）

### 1. 生成 release keystore

在自己的电脑上执行（需要 JDK 17，Mac 上 Homebrew 的 `openjdk@17` 自带 `keytool`）：

```bash
keytool -genkeypair -v \
  -keystore dsh-work-release.jks \
  -alias dsh-work \
  -keyalg RSA -keysize 4096 -validity 10000 \
  -dname "CN=dsh-work, O=<公司名>, C=CN"
```

按提示设置密码（keystore 密码和 key 密码可以相同）。

**这个文件和密码丢了，之后的版本就无法覆盖安装**（员工只能卸载重装）。请把 `dsh-work-release.jks` 和密码一起离线备份两份（如公司密码管理器 + 加密 U 盘），不要提交到 Git。

### 2. 添加 GitHub Secrets

仓库 **Settings → Secrets and variables → Actions → New repository secret**，添加四项：

| 名称 | 内容 |
| --- | --- |
| `ANDROID_KEYSTORE_BASE64` | `base64 -i dsh-work-release.jks \| pbcopy`（Mac，复制到剪贴板后粘贴） |
| `ANDROID_KEYSTORE_PASSWORD` | keystore 密码 |
| `ANDROID_KEY_ALIAS` | `dsh-work`（上面 `-alias` 的值） |
| `ANDROID_KEY_PASSWORD` | key 密码 |

可选：同一页面的 **Variables** 里添加 `DSH_ANDROID_BASE_URL`（App 登录页默认的服务器地址，例如 `https://192.168.1.99:4174`），员工就不用手动填服务器。

### 3. 服务端

- 默认从 `DSH_WORK_GITHUB_REPOSITORY`（`runtime.env` 已有）同步，Mac mini 需要能访问 `api.github.com` 和 GitHub 发布附件下载地址（与发布监视器相同）。如需代理，在 `runtime.env` 设置 `HTTPS_PROXY` 并加 `NODE_USE_ENV_PROXY=1`。
- `DSH_WORK_ANDROID_RELEASE_SYNC=false` 关闭同步；此时可手工把 `latest.json`（格式同 `android-release.json`）和 APK 放进 `${DSH_WORK_DATA_ROOT}/mobile-app/android/`。
- `DSH_WORK_ANDROID_RELEASE_REPOSITORY` 可指定另一个公开仓库。

- 若员工从公网访问，公网入口除已放行的 `/api/workbench/` 外，还要放行 `/auth/workbench/mobile-app/`（版本信息和下载）和员工端页面 `/app/android`。

### 4. 首次发布

Actions → **Android release** → Run workflow（分支选 `main`），版本号例如 `0.1.0`。完成后约 15 分钟内（或重启服务后立即）下载页可见。

## 安全说明

- APK 不含任何密钥，仓库本身公开，下载页和下载接口不要求登录。
- 签名由系统保证：签名不同的包无法覆盖安装；App 另外校验 SHA-256，服务端同步时也校验。
- 服务端只开放清单登记的文件名（`dsh-work-android-X.Y.Z.apk`），不按任意路径读目录。

## 已知限制

- 国内部分品牌（华为、小米、OPPO、vivo 等）安装未上架应用时会有“未经检测/风险”提示，需员工选择继续安装；下载页有说明。
- 微信、钉钉内置浏览器可能拦截 APK 下载，需选择“在浏览器打开”。
- 纯血鸿蒙不能安装 APK。
