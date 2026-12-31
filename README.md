# Bookeeper

泵车 / 搅拌车记账与看板。前后端使用 TypeScript，服务端基于 Node.js + MySQL，运行时只依赖 `mysql2`。

打开 [Bookeeper 看板](https://lollipopz.cn/#board)。

## 登录与成员

首次升级用 `admin` 和原访问密码重新登录。已有账单、字典和计价规则沿用原数据。网站与命令行分别登录，成员共享一本账。网站不开放自行注册。

打开右上角「账户中心」可以修改密码、查看登录设备、退出指定设备或退出其他所有设备。勾选「保持登录」默认有效 7 天，取消勾选时使用浏览器会话 Cookie，服务器最长保留 12 小时。修改密码会退出其他设备。

| 角色 | 可用操作 |
| --- | --- |
| 只读 | 查看账单、汇总、计价过程，使用 CLI 试算 |
| 记账员 | 另可录入、修改、补充客户和车型、导出 CSV |
| 管理员 | 另可删除、维护计价和字典、管理成员 |

管理员在「成员管理」里新建、停用成员，修改权限或重置密码。管理操作需要再次验证管理员本人的密码。新建和重置时使用临时密码，成员首次登录必须换成自己的密码（12 至 128 个字符）。改角色、停用及重置密码会撤销该成员的全部登录。系统保留至少一位启用中的管理员。

忘记管理员密码时，有服务器终端权限的维护人可在部署目录运行以下命令。按提示输入两次新密码，成功后该管理员的所有会话失效。仅支持已启用的管理员。

```bash
docker compose exec bookeeper node dist/src/server/recover-admin.js admin
```

## 命令行和 Codex

客户端需要 Node.js 20 或更高版本。在仓库根目录安装，或直接用 `node skills/bookeeper/scripts/bookeeper.mjs` 代替命令名。默认连接 `https://lollipopz.cn`。连接其他部署时对每条命令指定相同的 `--base-url`，网页「账户中心 → 登录设备」里可复制登录命令。

```bash
npm install -g ./skills/bookeeper
bookeeper login --username admin
bookeeper whoami
bookeeper summary --scope all --from 2026-12-01 --to 2026-12-31
bookeeper list --scope pump --customer 示例甲 --from 2026-12-15 --to 2026-12-15
bookeeper export --scope all --from 2026-12-01 --to 2026-12-31 --out december.csv
```

按终端提示输入密码。CLI 按站点保存会话，Windows 使用当前用户的 DPAPI，其他系统使用权限为 `0600` 的文件。`bookeeper passwd` 交互式改密，`bookeeper sessions` 查看设备，`bookeeper logout` 退出本机，`bookeeper logout --others` 退出其他设备。每条命令均支持 `--json`。

使用 UTF-8 JSON 文件试算和预览。下例中的 `input.json` 包含一笔搅拌车出车记录。

```json
[{"scope":"mixer","entry_date":"2026-12-15","customer_name":"示例乙","remark":"8+3"}]
```

```bash
bookeeper quote --file input.json
bookeeper add --file input.json --json
```

以上两条命令均不写账。将预览的完整 JSON 以 UTF-8 保存为 `preview.json`，核对日期、客户、车型、方量、金额及同日已有记录。确认新增时运行 `bookeeper add --file preview.json --commit`。每批最多 200 条，提交时再次核价，方量或金额变化会拦截整批。新版预览带有 `request_id`。中断或超时后优先查账，再用同一账号和原预览文件重试。命中回执时会返回原记录编号、`replayed: true` 和 `added: 0`。重新预览会生成新的编号，适用于确实需要再记一批相同出车的情况。旧预览不具备这项保护。

将 `skills/bookeeper` 整个目录复制到 `$CODEX_HOME/skills/bookeeper`（默认 `~/.codex/skills/bookeeper`），在新对话输入「用 $bookeeper 对比昨天的出车明细和这份 CSV，两边漏记的都标出来」。技能沿用当前系统用户的 CLI 会话，按登录账号的权限执行。详见 [技能说明](skills/bookeeper/SKILL.md)。

## 两张表

| 表 | 列 |
| --- | --- |
| 泵车表 | 日期、车型、客户名称、方量、备注 |
| 搅拌车表 | 日期、客户名称、方量、备注、车型（选填） |

搅拌车的方量可以留空：备注里写 `12*2+11` 这类算式，服务端按“方量公式”自动算出 35。

## 功能

- **录入** 选择日期后逐行填写，一天一批，同一批可混合泵车和搅拌车。切换上方车种只影响空行和以后新增的行。修改已有记录时会暂存新增草稿，保存或取消后恢复。草稿只在当前页面内保留。登录超时后，在同一标签页内用原账号重新登录可恢复 15 分钟内暂存的录入。主动退出、刷新页面、换账号或账号权限变更会清除暂存。跨过午夜时，空白录入页会按服务器时区更新“今天”，已有草稿和手选日期保持不变。
- **保存前核对** 逐行检查金额和方量。相似记录会显示同批行号或当天记录编号，确认确有多趟时仍能保存。若没收到保存结果，保留页面并点“核对并重试”。若另一台设备已修改这笔账，页面将阻止旧页面覆盖或删除。编辑搅拌车备注时，可选择保留原方量或按新备注重算，手填金额保持原值。
  - 按出车日期匹配计价规则。**手填金额优先，零元也有效**。清空手填值即可恢复自动计算。点击看板或最近记录中的金额可查看计算过程。
- **看板** 按日期区间、车种、客户、车型和关键词筛选。可选出车日、翻到相邻出车日或查看今天的明细。修改筛选条件后先查询再导出。看板和 CSV 默认包含全部匹配记录，CSV 带 BOM，Excel 可直接打开。末尾两列为记录编号和核价状态。看板可定位缺单价或公式异常的记录，缺单价时仍可能按保底金额计费。关键词中的 % 和 _ 按字面搜索。
- **配置**
  - 客户名称和车型可以增删，录入时输入新值也会自动收录。
  - [计价规则](https://lollipopz.cn/#pricing) 首页显示通用价和客户专价。「算一笔」会随方量、客户自动试算，点击专价旁的「试算」可带入该客户。试算不会写入账本。
  - 点击「调整通用价」或客户旁的「修改」可设置生效日、每方单价和起步价。客户专价按名称精确匹配，采用出车日期前或当日最近的一条。留空的价格跟随该版本的通用价。公式和精度在「高级设置」中。
  - 点击「试算并预览调价影响」可看单笔算价、受影响的记录数、金额差额和明细示例。检查后点击「确认保存」会新增一个版本。预览后若相关账单或规则已变，需要重新试算。
  - 版本按出车日生效，到下一版生效日前一天为止。同日多版采用最后保存的版本。首版之前和没有日期的记录沿用原规则。调价会重新计算区间内的自动金额，保留已存方量和手填金额。可以从历史版本套用草稿，再指定日期保存。
  - 自定义公式中的 `单价` 按客户和车型匹配，未命中时依次回退到客户默认、车型默认、全局默认（`*`）。发布时会保存对应车种的单价快照。修改单价表后，需在新版本中选用最新单价。尚未使用版本的原始公式若引用单价，仍会使用实时单价表。
  - 自定义公式支持以下变量。

    | 列 | 说明 |
    | --- | --- |
    | `日期` `车型` `客户名称` `方量` `备注` | 当前行的列值 |
    | `单价` | 按当前行客户 / 车型查出来的单价 |

    支持的函数：`单价(客户[, 车型])`、`算式(备注)`、`round(x, n)`、`if(条件, 成立, 否则)`、`max` / `min` / `abs` / `sum`。

    默认配置：

    | 表 | 方量公式 | 金额公式 |
    | --- | --- | --- |
    | 泵车 | `方量` | `if(客户名称 == "蒲发混凝土" && 日期 >= "2026-09-01", max(600, 20 * 方量), max(800, 20 * 方量))` |
    | 搅拌车 | `算式(备注)` | `30 * 方量` |

    公式由自研的词法/语法分析器求值，**不使用 `eval`**，只允许算术、比较、逻辑运算和上面这些函数。

## 本地运行

```bash
cp .env.example .env
# 先设置下方的数据库密码、APP_PASSWORD、SESSION_SECRET 和 PUBLIC_ORIGIN
docker network create web   # 首次
docker compose up -d --build
```

Compose 默认只在 Docker 网络上开放服务，使用网关访问。要通过 <http://localhost:3000> 本地调试，可用 Node.js 20 或更新版本直接运行。把 `PUBLIC_ORIGIN` 设为 `http://localhost:3000`，在 `.env` 中配置 `DB_HOST`、`DB_PORT`、`DB_NAME`、`DB_USER` 和 `DB_PASSWORD` 指向本机 MySQL，然后执行以下命令。

```bash
npm ci
npm run build
npm start
```

```bash
npm run dev        # 监听 TypeScript 变更，编译成功后重启服务
npm run typecheck  # 检查前后端和测试的类型
npm test          # 编译并运行测试，API 测试使用内存存储
```

构建产物在 `dist/`，包括浏览器脚本、静态资源和数据库建表语句。开发时修改 HTML、CSS 或建表语句后，可以运行 `npm run copy:assets` 同步这些文件。Docker 镜像在构建阶段完成编译。

## 环境变量

| 变量 | 说明 |
| --- | --- |
| `MYSQL_ROOT_PASSWORD` / `MYSQL_PASSWORD` | 数据库密码（必填） |
| `MYSQL_DATABASE` / `MYSQL_USER` | 默认 `bookeeper` |
| `APP_PASSWORD` | 仅空账号表首次初始化 admin 时使用，缺失时拒绝初始化。此后修改环境变量不会重置账号 |
| `SESSION_SECRET` | 独立的长随机会话密钥，换值后所有设备需要重新登录 |
| `SESSION_TTL_HOURS` | 保持登录有效时长，默认 168 小时，最长 30 天 |
| `PUBLIC_ORIGIN` | 用户实际访问的协议、域名与端口。Compose 默认 `https://lollipopz.cn` |
| `TIME_ZONE` | 默认 `Asia/Shanghai` |

## 部署

推送到 `main` 后，GitHub Actions 在临时 MySQL 上验证 CLI、登录和写入流程，并运行回归测试。通过后经 SSH 部署，最后检查公开入口、前端资源版本和未登录访问账本时的 401 响应。

`scripts/deploy.sh` 做的事：

1. 把服务器上的 `$HOME/.bookeeper_env` 复制成 `.env`（运行时配置不随仓库走）；
2. 检查必填变量，确保外部网络 `web` 存在；
3. `docker compose build && docker compose up -d --remove-orphans`（旧的 `bookeeper` 容器会被同名服务替换，MySQL 首次启动自动建库）；
4. 轮询 `/api/health` 直到就绪，失败则打印日志并返回非零；
5. reload 独立网关 `~/gateway` 里的 nginx（容器 IP 变了必须 reload）；
6. 输出 `docker compose ps`。

服务器上需要存在 `$HOME/.bookeeper_env`，至少包含：

```bash
MYSQL_ROOT_PASSWORD=...
MYSQL_PASSWORD=...
SESSION_SECRET=...
APP_PASSWORD=...
```

## 目录结构

```
src/server/    HTTP 服务、公式引擎、数据访问、鉴权
src/public/    单页前端（index.html / app.ts / styles.css）
src/shared/    前后端共用的账目与 API 类型
skills/bookeeper/  命令行客户端和 Codex 技能
db/schema.sql  建表语句（幂等，启动时自动执行）
scripts/       deploy.sh
tests/         公式与 API 测试
```

## API

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/health` | 存活探针（含数据库连通性） |
| POST | `/api/login`、`/api/logout` | 使用 username、password、remember 登录，或退出当前会话 |
| GET | `/api/session` | 当前身份和到期时间 |
| POST | `/api/account/password` | 提交 current_password、new_password，成功后换发会话 |
| GET | `/api/account/sessions` | 当前账号的登录设备 |
| POST | `/api/account/sessions/:id/revoke`、`/api/account/revoke-others` | 退出指定的其他设备或全部其他设备 |
| GET / POST | `/api/accounts` | 管理员查看或创建成员 |
| PUT / POST | `/api/accounts/:id`、`/api/accounts/:id/revoke` | 修改成员（含 revision）或退出该成员全部设备，均需 current_password |
| GET | `/api/meta` | 表结构、字典、公式、单价和计价版本 |
| GET | `/api/records` | 记录列表（支持 scope/from/to/customer/model/q） |
| POST | `/api/records` | 新增记录 |
| POST | `/api/records/batch` | 整批验证和保存。可传 request_id（32 位小写十六进制或 UUID）按账号防重，重复编号换内容返回 409。行内可传 expected_volume、expected_amount 核价，编辑时可传 expected_record 校验原值 |
| PUT / DELETE | `/api/records/:id` | 修改或删除。可在 JSON 请求中传 expected_record 核对原值，发生冲突时返回 409 |
| GET | `/api/dashboard` | 看板汇总（KPI + 分组 + 明细） |
| GET | `/api/export.csv` | 导出 CSV |
| POST | `/api/pricing/quote` | 按出车日期试算 1 至 200 条记录，逐条返回金额、方量和原因 |
| POST | `/api/pricing/preview` | 按 scope、effective_from、plan 和可选 sample 预览调价影响，不写库 |
| POST | `/api/pricing/versions` | 提交相同参数和预览返回的 token，复核成功后追加计价版本 |
| POST | `/api/evaluate` | 单条表达式求值 |
| POST / DELETE | `/api/dicts`、`/api/dicts/:id` | 字典维护 |
| POST / PUT / DELETE | `/api/prices`、`/api/prices/:id` | 单价维护 |
| PUT | `/api/formulas` | 兼容未发布过计价版本的车种，保存原始公式 |

当前服务按单进程部署。同一进程的账单、单价和计价版本写操作依次执行。MySQL 另有唯一键防止同时覆盖同一版计价规则。若扩展为多实例，应在数据库事务中统一协调账单与计价写入。
