-- 运营概览改版与终端统计（docs/design/usage-overview-revamp-plan.md，UO-S1）。
-- 原编号 0143，因下游 fork 已发布 0143～0148 改为 0149；已按旧名执行过的库会再执行一次，语句幂等。
-- 页面访问与员工发起的运行记下终端类别（服务端按登录来源与 User-Agent 判定，不存完整 User-Agent）。
-- 不改写已有行：空值只代表上线前的历史记录，统计时计为电脑浏览器（UO5）。
-- 上线后新建的运行一律写值，不来自终端的写 'none'（定时任务、主动任务、按计划自动执行的项目任务、系统运行）。

alter table product_events
  add column if not exists terminal text
    check (terminal in ('desktop-browser', 'dingtalk-desktop', 'dingtalk-mobile', 'mobile-browser', 'android-app'));

alter table runs
  add column if not exists client_terminal text
    check (client_terminal in ('desktop-browser', 'dingtalk-desktop', 'dingtalk-mobile', 'mobile-browser', 'android-app', 'none'));
