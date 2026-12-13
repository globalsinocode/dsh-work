# 可见范围（RO-S2）

规则见[功能规则](../../docs/development/feature-rules.md)第 5、8、11 节（RO5）。Agent、Skill、企业知识库共用一套“可见范围”：全体员工，或指定部门（默认含下级）和指定人员。证据层级与写法见[验收目录索引](../TEST-CATALOG.md)。

### VIS-P0-01 管理端设置 Agent 的可见范围（谁能用）

**优先级：** P0 · **角色：** 平台管理员（冒烟测试身份） · **运行层级：** 组件测试、内存数据<br>
**前置数据：** 一个已发布的 Agent、一棵部门树与若干员工<br>
**spec：** `apps/admin-web/src/components/VisibilityPicker.test.ts`、`apps/admin-web/src/components/agent-editor/AudienceTree.test.ts`

1. Agent 配置页「谁能用」是一棵部门树，第一行“全部员工”，勾上后其余部门与人员自动包含（显示为已勾选、不可改）；不再出现“可见角色”。
2. 勾选部门即包含其下级部门与人员；部门可展开勾选个别人员，可按部门或姓名搜索；右侧列出已选项，可逐个移除，并显示“N 人可以使用 · 包含你/不包含你”。
3. 一个都没选时不能前进或保存，并就地提示“请选择谁能用它”。
4. 保存后再次打开，选择保持不变；Skill 与企业知识库的可见范围仍用同一套部门/人员数据（`VisibilityPicker`）。

**验收：** 页面没有角色形式的可见范围；三处资源保存的可见范围结构一致（全部 / 部门含下级 / 人员）。

### VIS-01 Agent 按部门与人员可见，组织调整即时生效

**优先级：** P1 · **角色：** 平台管理员、三位员工（甲在“销售部”，乙在“销售部”的下级“华东组”，丙不在销售部） · **运行层级：** 专用可丢弃 PostgreSQL、真实服务<br>
**前置数据：** 一个已发布 Agent；上述部门与员工<br>
**spec：** `server/src/infrastructure/postgres/resource-visibility.integration.test.ts`

1. 可见范围设为“销售部（含下级）”：甲、乙在 AI 同事目录中能看到并能发起对话；丙看不到，直接按该 Agent 发起被拒绝。
2. 改为“销售部（仅本部门）”：乙不再可见、发起被拒绝，甲不受影响。
3. 加上指定人员丙：丙可见并可发起。
4. 把甲移出销售部：甲立即不可见，已有会话再次发送时执行前复核拒绝。停用的部门不计入。
5. 可见范围设为“全体员工”：三人都可见；停用账号不可见。
6. 项目空间中加入该 Agent 仍按添加人能否看到判断（现有准入不变）。

**验收：** 目录、发起对话与执行前复核三处口径一致；每次修改写审计。

### VIS-02 Skill 可见范围改为部门与人员

**优先级：** P1 · **角色：** 平台管理员、两位员工 · **运行层级：** 专用可丢弃 PostgreSQL、真实服务<br>
**前置数据：** 一个已发布、全员可见的 Skill；固定引用该 Skill 的 Agent<br>
**spec：** `server/src/infrastructure/postgres/skill-visibility.integration.test.ts`

1. Skill 详情把可见范围改为“销售部”（须填原因，写审计）：销售部员工在 Skill 广场能看到并选用，其他员工看不到，直接按该 Skill 发起被拒绝。
2. 审核员工提交的 Skill 时，选择可见范围用同一个选择器（全体员工或非空的部门与人员）。
3. Agent 固定引用的 Skill 不受 Skill 可见范围限制（现有规则不变）。
4. 改回“全体员工”后所有员工重新可见。

**验收：** Skill 广场、`list_available_skills` 与执行前复核口径一致。

### VIS-03 企业知识库可授给全体员工与指定人员

**优先级：** P1 · **角色：** 平台管理员、知识库归属部门的员工 · **运行层级：** 专用可丢弃 PostgreSQL、真实服务<br>
**前置数据：** 一个已授给归属部门的知识库<br>
**spec：** `server/src/infrastructure/postgres/resource-visibility.integration.test.ts`、`server/src/http/knowledge-admin-api.integration.test.ts`

1. 管理端可把知识库授给“全体员工”或指定人员；被指定的人员即使不在任何部门也能看到并在对话中添加。
2. 员工端的授权调整仍只能授给部门（现有规则不变），员工授予的部门授权可由员工撤销，管理员再次授予后员工不能撤销。
3. 撤销后立即不可见；所选知识库已不可见时对话中照常提示“你已无权查看”。

**验收：** 知识库可见与 Agent、Skill 使用同一套计算规则。

### VIS-04 迁移把按角色可见换算为部门与人员，每名员工可用清单不变

**优先级：** P1 · **角色：** 系统迁移 · **运行层级：** 专用可丢弃 PostgreSQL<br>
**前置数据：** 迁移前：Agent 可见角色含“员工”、含授给部门的角色、含直接授予的角色；Skill 可见角色为空（全员）与指定角色；知识库部门授权<br>
**spec：** `server/src/infrastructure/postgres/resource-visibility-migration.integration.test.ts`

1. 可见角色含“员工”（`role-employee`）或 Skill 未设置可见角色 → 全体员工。
2. 授给部门的角色 → 对应部门（沿用“包含下级”）；直接授予的角色 → 当前持有人（只计未过期的授予）。
3. 知识库的部门授权不迁移，仍保存在原授权表中（授予方式不变）；新表只为知识库补充“全体员工”和“指定人员”。
4. 迁移前后对每名员工比较可用 Agent 与 Skill 清单：一致则不记录；不一致（例如有效期角色换算为长期的人员授权）逐条写入迁移报告。
5. 旧字段 `agents.visible_role_ids`、`skills.visible_role_ids` 已删除（RO-S6，迁移 0161）。

**验收：** 迁移在一个事务内完成；没有静默放宽或收窄。

