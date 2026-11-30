-- 功能规则第 5 节：Skill 业务分类清单由服务端唯一维护，数据库不设 CHECK。
--
-- 只把可变的 skills.category 历史自由文本归为“其他”；已发布 skill_versions 不更新，
-- 避免触发 skill_versions_immutable 并破坏历史配置指纹。读取投影会把版本上的未知值映射为
-- “其他”，新草稿与新版本由服务层只写规范分类。

update skills
   set category = '其他'
 where category not in ('办公与文档', '数据与分析', '写作与内容', '研发与技术', '业务与客户', '沟通与协作', '其他');
