-- An OAuth provider can require a verified userinfo subject for this connector.
alter table mcp_oauth_clients add column userinfo_endpoint text;
alter table mcp_oauth_clients add constraint mcp_oauth_userinfo_revocation_check
  check (userinfo_endpoint is null or revocation_endpoint is not null);

create table mcp_oauth_subject_bindings (
  tenant_id text not null,
  connector_id text not null,
  user_id text not null,
  subject text not null check (length(subject) between 1 and 512),
  primary key (tenant_id, connector_id, user_id),
  unique (tenant_id, connector_id, subject),
  foreign key (tenant_id, connector_id) references mcp_oauth_clients (tenant_id, connector_id) on delete cascade,
  foreign key (tenant_id, user_id) references users (tenant_id, id)
);
