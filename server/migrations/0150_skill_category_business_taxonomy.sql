-- Skill 业务分类（2026-12-03）：把既有 Skill 按业务场景归入新分类清单（业务分类清单见
-- src/modules/skill/skill-categories.ts；本迁移只回填数据，清单演进不需要每次迁移）。
--
-- 只改可变的 skills.category；已发布版本分类保留历史值（版本不可变，且分类参与配置指纹）。
-- 幂等：按 name 覆盖更新；未在映射表中的 Skill（例如发布后新建的 Skill）保持原分类，只记 NOTICE。

create temp table _skill_category_taxonomy (name text primary key, category text not null) on commit drop;

insert into _skill_category_taxonomy (name, category) values
  -- MES 生产
  ('LightMES生产数据查询', 'MES 生产'),
  ('MES取数陷阱库', 'MES 生产'),
  ('OEE三色灯效率查询', 'MES 生产'),
  ('安灯数据查询', 'MES 生产'),
  ('工单查询', 'MES 生产'),
  ('异常上报查询', 'MES 生产'),
  ('报工明细查询', 'MES 生产'),
  ('换模及时率分析', 'MES 生产'),
  ('排产结果查询', 'MES 生产'),
  ('标准工时查询', 'MES 生产'),
  ('注塑产出工时分析', 'MES 生产'),
  ('注塑报工及时性检查', 'MES 生产'),
  ('呆滞库存趋势分析', 'MES 生产'),
  ('物料制程能力统计', 'MES 生产'),
  ('装配效率改善工具箱', 'MES 生产'),
  ('装配机种系数', 'MES 生产'),
  ('装配车间人效分析', 'MES 生产'),
  ('车间欠料诊断', 'MES 生产'),
  ('车间绩效评分表', 'MES 生产'),
  -- PLM 研发
  ('三品PLM用户手册', 'PLM 研发'),
  ('三品PLM进度看板', 'PLM 研发'),
  ('塑胶模具DFM检查', 'PLM 研发'),
  -- 品质管理
  ('不良品清查隔离处置', '品质管理'),
  ('客户NSR问题处理', '品质管理'),
  ('投诉报告撰写', '品质管理'),
  ('控制计划与SIP评审', '品质管理'),
  ('组装品质损失归因', '品质管理'),
  ('装配品质良率分析', '品质管理'),
  ('金属硬度检测选型', '品质管理'),
  ('首件合格率统计', '品质管理'),
  ('首件检验及时率', '品质管理'),
  -- 文档办公
  ('Excel 多文件合并', '文档办公'),
  ('Excel 转 Markdown', '文档办公'),
  ('Word 报告排版', '文档办公'),
  ('加密Office文档处理', '文档办公'),
  ('数据脱敏', '文档办公'),
  ('文档处理', '文档办公'),
  ('文档转 Markdown 本地版', '文档办公'),
  ('文档转Markdown', '文档办公'),
  ('工作汇报生成', '文档办公'),
  ('markdown-converter', '文档办公'),
  -- AI 方法
  ('上下文工程', 'AI 方法'),
  ('任务拆解与排期', 'AI 方法'),
  ('会话交接', 'AI 方法'),
  ('想法打磨', 'AI 方法'),
  ('方案拷问', 'AI 方法'),
  ('方案深挖追问', 'AI 方法'),
  ('给AI写文档', 'AI 方法'),
  ('转问卷', 'AI 方法'),
  ('需求访谈对话', 'AI 方法'),
  ('context-engineering', 'AI 方法'),
  ('grilling', 'AI 方法'),
  ('interview-me', 'AI 方法'),
  ('skill-creator', 'AI 方法'),
  -- 研发技术
  ('代码评审与质量', '研发技术'),
  ('前端界面工程', '研发技术'),
  ('增量实现', '研发技术'),
  ('测试驱动开发', '研发技术'),
  ('规格驱动开发', '研发技术'),
  ('调试与错误恢复', '研发技术'),
  ('debugging-and-error-recovery', '研发技术'),
  ('spec-driven-development', '研发技术'),
  -- 通用协作
  ('Tita OKR数据查询', '通用协作'),
  ('Tita OKR部门分析', '通用协作'),
  ('damages-method-selector', '通用协作'),
  ('defendant-profiling', '通用协作'),
  ('evidence-collection-playbook', '通用协作'),
  ('patent-core-verifier', '通用协作'),
  ('remedy-strategy-selector', '通用协作');

do $$
declare
  unmatched int;
begin
  select count(*) into unmatched
    from skills s
   where not exists (select 1 from _skill_category_taxonomy t where t.name = s.name);
  if unmatched > 0 then
    raise notice '有 % 个 Skill 不在本次分类映射中，保持原分类', unmatched;
  end if;
end $$;

update skills s
   set category = t.category
  from _skill_category_taxonomy t
 where t.name = s.name;

-- 兜底：不在这 7 类里的既有分类（含 0144 归入的“其他”、安装时的自由文本）统一归默认分类，
-- 保证迁移后 skills.category 全部落在清单内；之后新增/发布的分类由服务层 normalize 保证。
update skills
   set category = '通用协作'
 where category not in ('MES 生产', 'PLM 研发', '品质管理', '文档办公', 'AI 方法', '研发技术', '通用协作');
