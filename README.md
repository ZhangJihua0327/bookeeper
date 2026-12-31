# Bookeeper

泵车 / 搅拌车记账与看板。前后端使用 TypeScript，服务端基于 Node.js + MySQL，运行时只依赖 `mysql2`。

打开 [Bookeeper 看板](https://lollipopz.cn/#board)。

## 两张表

| 表 | 列 |
| --- | --- |
| 泵车表 | 日期、车型、客户名称、方量、备注 |
| 搅拌车表 | 日期、客户名称、方量、备注、车型（选填） |

搅拌车的方量可以留空：备注里写 `12*2+11` 这类算式，服务端按“方量公式”自动算出 35。

## 功能

- **录入** 支持手填和照片识别。一天一批，同一批可混合泵车和搅拌车。切换上方车种只影响空行和以后新增的行。修改已有记录时会暂存新增草稿，保存或取消后恢复。草稿只在当前页面内保留。
  - 按出车日期匹配计价规则。**手填金额优先，零元也有效**。清空手填值即可恢复自动计算。点击看板或最近记录中的金额可查看计算过程。
  - 可选择文件、手机拍照、拖拽或用 **Ctrl+V** 粘贴截图。阿里云百炼视觉模型返回结果后，先核对本张日期再加入草稿。只有月日时按录入日期补年份，缺少日期需手选。同日可追加多张照片，多日账页请按天分开录入。**识别结果不会直接写库**。
- **看板** 按日期区间、车种、客户、车型和关键词筛选。可选出车日、翻到相邻出车日或查看今天的明细。修改筛选条件后先查询再导出。看板和 CSV 默认包含全部匹配记录，CSV 带 BOM，Excel 可直接打开。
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
docker network create web   # 首次
docker compose up -d --build
```

打开 <http://localhost:3000>。也可以使用 Node.js 20 或更新版本直接运行。将 `.env` 中的数据库配置指向本机 MySQL，然后执行以下命令。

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
| `APP_PASSWORD` | 访问密码；留空则不做校验 |
| `SESSION_SECRET` | 会话签名密钥（必填，改掉会让已登录用户失效） |
| `TIME_ZONE` | 默认 `Asia/Shanghai` |
| `DASHSCOPE_API_KEY` | 阿里云百炼 API Key，用于「拍照」识别；留空则该页不可用 |
| `DASHSCOPE_VL_MODEL` | 视觉模型，默认 `qwen3-vl-plus` |

## 部署

生产部署仍由 GitHub Actions 完成（`.github/workflows/deploy.yml`）：push 到 `main` → Actions SSH 到服务器 → `git reset --hard origin/main` → 执行 `scripts/deploy.sh`。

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
db/schema.sql  建表语句（幂等，启动时自动执行）
scripts/       deploy.sh
tests/         公式与 API 测试
```

## API

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/health` | 存活探针（含数据库连通性） |
| GET | `/api/meta` | 表结构、字典、公式、单价和计价版本 |
| GET | `/api/records` | 记录列表（支持 scope/from/to/customer/model/q） |
| POST | `/api/records` | 新增记录 |
| POST | `/api/records/batch` | 整批验证和保存，支持逐行核对 expected_volume 与 expected_amount |
| PUT / DELETE | `/api/records/:id` | 修改 / 删除 |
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
