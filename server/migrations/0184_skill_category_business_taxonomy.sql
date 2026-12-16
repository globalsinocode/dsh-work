-- Skill 业务分类（2026-12-05）：把既有 Skill 按业务场景归入新七类（唯一清单见
-- src/modules/skill/skill-categories.ts；本迁移只回填数据，清单演进不需要每次迁移）。
--
-- 只改可变的 skills.category；已发布版本分类保留历史值（版本不可变，且分类参与配置指纹）。
-- 生产现有 70 个 Skill（69 个唯一名称；“任务拆解与排期”有两条稳定 Skill 记录）均由本表命中。部署预检须先
-- 导出 Skill ID→分类，确认恰为预期 70 个 ID、除已登记的这一组重复名称外无歧义；迁移后按 ID 逐项比对。
-- 本 SQL 仍兼容全新/测试环境：映射之外的新 Skill按下面的明文旧值表归一化，未知值归默认类。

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
  total int;
  matched int;
  unmatched int;
  unexpected_duplicates int;
  planning_duplicates int;
begin
  select count(*) into total from skills;
  select count(*) into matched from skills s join _skill_category_taxonomy t on t.name = s.name;
  select count(*) into unmatched
    from skills s
   where not exists (select 1 from _skill_category_taxonomy t where t.name = s.name);
  select count(*) into unexpected_duplicates from (
    select name from skills where name <> '任务拆解与排期' group by name having count(*) > 1
  ) duplicate_names;
  select count(*) into planning_duplicates from skills where name = '任务拆解与排期';

  -- 生产基线是 70 条：必须 70 条全命中，且只允许现场已登记的同名双记录。
  if total = 70 and (matched <> 70 or unmatched <> 0 or unexpected_duplicates <> 0 or planning_duplicates <> 2) then
    raise exception '生产 Skill 分类映射不完整或名称存在未登记歧义：total=%, matched=%, unmatched=%, unexpected_duplicates=%, planning_duplicates=%',
      total, matched, unmatched, unexpected_duplicates, planning_duplicates;
  end if;
  if unmatched > 0 then
    raise notice '有 % 个 Skill 不在生产分类映射中，将按旧值映射或默认分类处理', unmatched;
  end if;
end $$;

update skills s
   set category = t.category
  from _skill_category_taxonomy t
 where t.name = s.name;

-- 旧标准七类的明文迁移口径；0144 已把更早的自由文本归为“其他”。
update skills
   set category = case category
     when '数据与分析' then 'MES 生产'
     when '研发与技术' then '研发技术'
     when '办公与文档' then '文档办公'
     when '写作与内容' then '文档办公'
     when '业务与客户' then '通用协作'
     when '沟通与协作' then '通用协作'
     when '其他' then '通用协作'
     else '通用协作'
   end
 where category not in ('MES 生产', 'PLM 研发', '品质管理', '文档办公', 'AI 方法', '研发技术', '通用协作');
