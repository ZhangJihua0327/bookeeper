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
  - 金额默认按「金额公式」实时算出来；也可以手动填一个金额，**填了就以手填为准**（明细里会标「手动」，导出 CSV 有「计价方式」列）。清空手填值即恢复按公式计算。
  - 可选择文件、手机拍照、拖拽或用 **Ctrl+V** 粘贴截图。阿里云百炼视觉模型返回结果后，先核对本张日期再加入草稿。只有月日时按录入日期补年份，缺少日期需手选。同日可追加多张照片，多日账页请按天分开录入。**识别结果不会直接写库**。
- **看板** 按日期区间、车种、客户、车型和关键词筛选。可选出车日、翻到相邻出车日或查看今天的明细。修改筛选条件后先查询再导出。看板和 CSV 默认包含全部匹配记录，CSV 带 BOM，Excel 可直接打开。
- **配置**：
  - 客户名称、车型两个字典都可以增删，录入时输入新值也会自动收录；
  - 单价按「客户 + 车型」配置，未命中时依次回退到客户默认、车型默认、全局默认（`*`）；
  - **公式可配置**，变量就是表里的列名：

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
| GET | `/api/meta` | 表结构、字典、公式、单价 |
| GET | `/api/records` | 记录列表（支持 scope/from/to/customer/model/q） |
| POST | `/api/records` | 新增记录 |
| PUT / DELETE | `/api/records/:id` | 修改 / 删除 |
| GET | `/api/dashboard` | 看板汇总（KPI + 分组 + 明细） |
| GET | `/api/export.csv` | 导出 CSV |
| POST | `/api/evaluate` | 公式试算（录入页实时预览、配置页测试都走这里） |
| POST / DELETE | `/api/dicts`、`/api/dicts/:id` | 字典维护 |
| POST / PUT / DELETE | `/api/prices`、`/api/prices/:id` | 单价维护 |
| PUT | `/api/formulas` | 保存公式 |
