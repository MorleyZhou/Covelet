# S3 和网盘同步配置

本页对应 2026-11-30 的开发实现。所有方案都使用 Covelet 现有的同步密码加密内容，再直接连接你选择的存储。公开的 Client ID / App Key 用于标识授权应用，不是访问账号的密钥。访问令牌和刷新令牌由同步密码加密后保存在当前设备，不进入完整备份或内容同步。

应用注册是发布者的一次性工作。通常使用者只需点击授权，不需要申请自己的应用。以下步骤供 Covelet 的维护者配置公开应用 ID；自建应用也可以在同步表单中填写 OneDrive Client ID / Dropbox App Key。

目前已有本地单元测试和模拟服务验证；没有用真实 AWS、MinIO、Microsoft、Google 或 Dropbox 账号完成验收。平台审核、租户策略、账号授权和生产回调地址仍需拿到应用 ID 后验证。

## 通用 S3：AWS S3、MinIO 和兼容服务

选择“通用 S3”，填写：

| 字段 | AWS S3 示例 | MinIO 示例 |
| --- | --- | --- |
| S3 服务地址 | `https://s3.us-east-1.amazonaws.com` | `https://s3.example.com:9000` |
| Bucket 名称 | 你的专用桶 | 你的专用桶 |
| 地域 | 桶所在地域，如 `us-east-1` | 服务器配置的地域，常见为 `us-east-1` |
| 桶地址格式 | 虚拟主机式 | 路径式 |
| 保存目录 | `covelet` | `covelet` |

地址只填写 S3 API 的 HTTPS 来源，不填写管理控制台地址、桶路径或查询参数。虚拟主机式会访问 `https://<bucket>.<endpoint-host>`，需要 DNS 和 TLS 证书支持；路径式会访问 `<endpoint>/<bucket>/...`。扩展只申请实际使用的来源，拒绝跨域重定向，因此 AWS 必须填写正确的地域端点。中国区和自定义部署按实际端点填写。

Firefox 的权限匹配目前不支持显式端口；在 Firefox 使用 MinIO 时，请通过标准 HTTPS 端口的反向代理地址连接。实现不会为绕过这一浏览器限制而自动扩大授权范围。参考：[浏览器权限模式的端口差异](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/Match_patterns)。

AWS 在 IAM 中创建仅访问专用桶及前缀的凭据，至少授予 `s3:ListBucket`、`s3:GetObject`、`s3:PutObject`。MinIO 在管理员配置中创建受限访问密钥。填写 Access Key ID、Secret Access Key；使用 STS 时另填临时安全令牌。不要使用根账号密钥。兼容服务必须实现 S3 SigV4、ListObjectsV2 和 `If-None-Match: *` 条件创建；仅有“S3 兼容”标识不能代替实际验证。

可以先“测试连接”，再“保存并同步”。“仅保存”不请求存储服务。服务器拒绝条件写入时会保留本地数据，不能通过关闭防覆盖来绕过。

参考：[AWS 条件写入](https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-writes.html)、[AWS API 权限](https://docs.aws.amazon.com/AmazonS3/latest/userguide/using-with-s3-policy-actions.html)、[MinIO S3 API 兼容性](https://docs.min.io/aistor/developers/s3-api-compatibility/)。

## OneDrive：申请 Client ID

前提是账号关联一个可管理的 Microsoft Entra 租户，并具有应用注册权限；仅有 Outlook / Hotmail 个人账号，直接打开管理中心可能进入没有关联目录的 Microsoft Services 租户并报错。个人开发者可按微软指引申请 Azure 账号，建立默认目录后再注册应用；已有目录时先切换到该目录，权限不足则由管理员授权。这不要求先购买企业邮箱或 Microsoft 365 企业版，最终使用同步的人也可以登录个人 OneDrive。参考：[微软对个人账号登录报错的说明](https://learn.microsoft.com/en-us/troubleshoot/entra/entra-id/app-integration/error-code-AADSTS50020-user-account-identity-provider-does-not-exist)、[应用注册前提](https://learn.microsoft.com/en-us/entra/identity-platform/quickstart-register-app)。

新 Azure 客户可查看 [Azure 免费账号入口](https://azure.microsoft.com/en-us/free/)，是否能申请以账号资格和身份验证结果为准。微软对在管理中心创建额外 Workforce 租户有付费及角色限制，不要把“创建额外租户”当作必须先做的步骤；应先检查注册账号已有的 Default Directory。参考：[租户创建限制](https://learn.microsoft.com/en-us/entra/fundamentals/create-new-tenant)。

1. 打开 [Microsoft Entra 管理中心](https://entra.microsoft.com/)，进入“应用注册”→“新注册”。名称可填 Covelet。
2. 面向个人和工作账号使用时，选择支持其他组织目录以及个人 Microsoft 账号的账户类型；组织管理员的策略可能限制注册或用户同意。
3. 打开 Covelet 的同步表单，选择 OneDrive，展开“授权应用配置”，复制实际显示的完整回调地址。Chrome、Edge 和 Firefox 的地址可能不同，分别登记需要支持的地址。
4. 在应用“身份验证”中配置 **移动和桌面应用 / 公共客户端**，登记回调地址，并允许公共客户端流程。此实现使用浏览器身份 API 加 PKCE，不使用服务器端 Client Secret。使用该平台配置是根据 Microsoft 公共客户端及浏览器身份 API 的组合做出的实现选择，实际令牌兑换仍需注册后的账号验收；不要把需要 Origin/CORS 的 SPA 配置与此流程混用。
5. 在 API 权限中添加 Microsoft Graph 的委派权限 `Files.ReadWrite.AppFolder`，允许离线授权 `offline_access`。不添加整盘访问、邮件或联系人权限。
6. 复制“应用程序（客户端）ID”，填到 Covelet 的 Client ID。点击“授权 OneDrive”，同意后设置同步密码并保存。

OneDrive 使用应用专属文件夹。读取文件时 Microsoft 会提供短期下载地址；如果需要新的 Microsoft 下载来源，Covelet 会显示“授权下载域名”。点击后只申请该来源，再重试同步。访问令牌不会发给下载来源，签名下载链接也不会写入配置或日志。

参考：[注册应用](https://learn.microsoft.com/en-us/graph/auth-register-app-v2)、[桌面公共客户端配置](https://learn.microsoft.com/en-us/entra/identity-platform/scenario-desktop-app-configuration)、[应用文件夹](https://learn.microsoft.com/en-us/graph/onedrive-sharepoint-appfolder)、[授权码与 PKCE](https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-auth-code-flow)。

## Google Drive：申请 Chrome 扩展 OAuth Client ID

1. 打开 [Google Cloud Console](https://console.cloud.google.com/)，创建或选择项目，启用 **Google Drive API**。
2. 在 Google Auth Platform 配置品牌信息、应用受众和测试用户。测试状态只能使用允许的账号；面向公众发布时按控制台要求完成发布或验证。
3. 添加范围 `https://www.googleapis.com/auth/drive.appdata`。这是本应用隐藏数据文件夹的权限，不是整盘读写权限。
4. 创建 OAuth 客户端，应用类型选择 **Chrome Extension**，填写实际 Covelet Chrome 扩展 ID。可在 `chrome://extensions` 的开发者模式下查看；本地加载与商店版本的 ID 必须分别正确匹配。不要为注册 OAuth 擅自改变当前本地扩展 ID。
5. 复制生成的 `...apps.googleusercontent.com` Client ID，通过下面的构建变量生成扩展，然后重新加载，点击“授权 Google Drive”。无需填写 Client Secret。

Google 的 Chrome 授权读取固定的 manifest `oauth2.client_id`，因此不能仅在运行时表单里替换。当前 Google 浏览器授权使用 Chrome `identity.getAuthToken`；Edge 和 Firefox 可使用“手动填写访问令牌”。手动令牌到期后需重新填写，不能冒充可自动续期的跨浏览器登录。

Google Drive 不保证文件名唯一。实现只创建不可变文件，校验同名副本的内容，避免覆盖；由于缺少可保证逻辑文件名唯一的原子条件创建，当前 Google Drive 不支持安全修改同步密码或自动清理旧版本。其他设备须使用相同授权应用、账号和保存目录。

参考：[Chrome 扩展 OAuth 注册流程](https://developer.chrome.com/docs/extensions/how-to/integrate/oauth)、[Google 应用数据文件夹](https://developers.google.com/workspace/drive/api/guides/appdata)、[Edge API 支持范围](https://learn.microsoft.com/en-us/microsoft-edge/extensions/developer-guide/api-support)。

## Dropbox：申请 App Key

1. 打开 [Dropbox App Console](https://www.dropbox.com/developers/apps)，选择 Create app。
2. 选择 Scoped access，内容范围选择 **App folder**，填写应用名称。
3. 在 Permissions 中启用 `files.metadata.read`、`files.content.read`、`files.content.write`，保存更改。无需整个 Dropbox 的访问范围。
4. 在 Settings 中登记 Covelet“授权应用配置”显示的完整 Redirect URI；每种扩展 ID 的回调地址都要登记。
5. 如控制台显示公共客户端 / PKCE 的选项，允许公共客户端 PKCE。复制 **App key**，填到 Covelet 的 App Key，点击“授权 Dropbox”。不使用 App secret。
6. 自用可先在开发状态授权测试账号；面向公开使用时，按 Dropbox 控制台要求申请生产状态和审核。

授权使用 PKCE 和离线刷新令牌。文件保存在应用专属目录内，写入采用禁止覆盖和禁止自动改名的模式。点击“手动填写访问令牌”也能使用已获授权的令牌，但该方式不会自动获得刷新能力。

参考：[Dropbox OAuth、App Folder 和 PKCE](https://docs.dropboxapi.com/dropbox-api/docs/oauth)。

## 将公开应用 ID 配入构建

OneDrive / Dropbox 可直接在表单填写，也可由维护者设置构建默认值；Google Chrome OAuth 必须在构建时配置。以下都是公开 ID，不是秘密：

```powershell
$env:COVELET_ONEDRIVE_CLIENT_ID = '<Microsoft 应用程序客户端 ID>'
$env:COVELET_DROPBOX_APP_KEY = '<Dropbox App key>'
$env:COVELET_GOOGLE_CLIENT_ID = '<Google Chrome Extension OAuth Client ID>'
npm run build:unpacked
```

在 `app` 目录运行。输出仍为 `app/dist/extension`；重新加载已安装的本地扩展后检查回调地址和授权流程。Firefox 构建保留独立目录，Google 的 Chrome OAuth 配置不会写入 Firefox manifest。

上线前需要真实验证：注册回调地址、个人及组织账号授权、撤销授权、令牌到期续期、跨设备首次同步、冲突和断网重试。申请公开应用 ID 不会自动代表这些验收已经通过。
