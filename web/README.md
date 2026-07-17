# PatternLift · 印花提取工作台(前端)

纯静态前端,零构建、零依赖,任意静态服务器可部署。

## 本地运行

```bash
cd web && python3 -m http.server 8080
# 打开 http://localhost:8080,默认 mock 模式,全部交互可独立验收
```

## 接入后端

1. `js/api.js` 顶部 `USE_MOCK` 改为 `false`
2. 后端按同文件 `RealAPI` 中的 endpoint 清单实现接口(该文件即前后端契约,任务对象字段见文件头部注释)
3. 前端与后端同源部署(`/api/v1/*` 反代到后端服务)即可,无需改其他代码

## 接口清单(后端待实现)

| Endpoint | 方法 | 说明 |
| --- | --- | --- |
| `/api/v1/me` | GET | 当前用户(接飞书 OAuth 后由登录态解析) |
| `/api/v1/logout` | POST | 退出登录 |
| `/api/v1/models` | GET | 可用模型清单(评测结论落定后配置) |
| `/api/v1/stats` | GET | 本月提取量/成功率/平均耗时/成本/额度 |
| `/api/v1/settings` | GET / PATCH | 用户偏好(默认模型、通知、自动重试、默认背景) |
| `/api/v1/integration` | GET / PATCH | 接口订阅配置(端点、secret、自动提取开关、事件日志) |
| `/api/v1/tasks` | GET | 当前用户任务列表(含 processing 的 progress/stage) |
| `/api/v1/tasks` | POST | 创建任务(multipart 传文件,或 JSON 传 image_url);提取阶段只需 model_id,产出高保真母版。尺寸/精度/饱和度/背景等为导出阶段后处理参数,不在此传 |
| `/api/v1/tasks/batch` | POST | 批量创建(前端多图一次提交;当前前端默认循环单建,可用此端点替换) |
| `/api/v1/tasks/:id` | DELETE | 取消排队/进行中任务 |
| `/api/v1/tasks/:id/rerun` | POST | 换模型重跑(新建关联任务,body: model_id) |
| `/api/v1/tasks/:id/review` | POST | 人工质检(body: verdict = approved/rejected/pending) |
| `/api/v1/tasks/review-batch` | POST | 批量质检(body: ids[], verdict) |
| `/api/v1/tasks/:id/patch` | POST | 修补回传:multipart 上传修补后的透明 PNG,后端存盘替换结果,返回新 result_url/thumb_url,并把 qc 置回 pending |
| `/api/v1/usage` | GET | 经营指标(query: period=month\|week):产量/平均单价/平均出稿/合格率 + 上期(环比)+ 日序列 + 分模型 |
| `/api/v1/notifications` | GET | 通知列表 |
| `/api/v1/notifications/read-all` | POST | 全部已读 |

另有 webhook 入口 `POST /api/v1/extract`(供独立站预售事件调用,payload 示例见页面"接口订阅"tab),鉴权用 Webhook Secret 签名。

**图片契约(商家主图):** `image_urls` 数组里**每个 URL 各建一个任务**。平台不做"主图识别",不臆测哪张是主图——主图由商家侧指定。商家系统应在推送前筛选,**只传需要提取的图**(主图 / 指定印花图),不要把整套商品图集甩过来,否则会对无关图空跑、浪费额度。理由:接口订阅是全自动、模型执行前没有人工质检闸门,选图的责任必须落在来源侧。

## 交付库与批量下载

质检合格(`qc: approved`)的任务汇集到「交付库」,人工勾选后批量下载,再自主交厂商打版。批量下载优先用浏览器 File System Access API(`showDirectoryPicker`,Chrome/Edge)直接写入用户选定的文件夹;Firefox/Safari 降级为逐个下载到默认目录。

**后端待办**:提供 `POST /api/v1/tasks/download-zip`(body: ids[]),把多张结果打包成一个 zip 返回,作为跨浏览器的可靠兜底(用户下载单个 zip 后解压)。前端在不支持目录选择器时可切到该方式。

## 印花修补(质检环节)

放大对比质检界面有「修补」入口,打开纯前端修补台(魔棒清孔/填色/吸管),修完导出透明 PNG 经 `POST /tasks/:id/patch` 回传,该任务转回待质检复检。全程在浏览器完成,后端只负责存盘替换。

后端注意事项:

- 存盘必须是**带 alpha 的原始透明 PNG**,不能把棋盘格预览背景烤进图;预览图与交付图物理隔离。
- 交付规格:透明 PNG、≥300dpi、标注物理尺寸(cm)。
- 修补图与自动抠图产物同规格入库,不做额外处理。

前端已针对大图(3600×4800≈1700 万像素)做差分撤销(不存全图快照);Web Worker 泛洪为后续优化项。

## 待决策

- 登录方案:任务按用户隔离依赖登录态,建议飞书扫码 OAuth
- 模型清单:`api.js` mock 中的 3 个模型按冒烟测试占位,等飞书 SBS 评测结果替换
- 交付库命名:当前用「交付库」,如需改为「打版清单 / 成品库」等,改 index.html 导航与 app.js 的 PAGE_META 即可
