-- 项目空间改进收尾（设计方案 14.8）：删除第 5、7 步下线后不再读写的存量表。
-- 项目档案（0089）：档案、整理批次与档案员状态，自 14.5 起不再读写；
-- 下线前固定在 Manifest 里的档案在恢复执行时去掉，不依赖这些表。
drop table if exists workspace_archive_inputs;
drop table if exists workspace_archivist_state;
drop table if exists workspace_archive_versions;

-- 员工端界面模式偏好（0094）：工作模式（A）已下线（14.7），只剩协作模式，偏好接口一并删除。
drop table if exists user_preferences;
