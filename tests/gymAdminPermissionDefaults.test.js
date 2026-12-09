"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const {
  syncGymAdminRolePermissions,
} = require("../src/services/gymAdminPermissionService");

test("system Gym Admin (including the Gym Owner) defaults to all gym permissions", async () => {
  const calls = [];
  const connection = { query: async (sql, params) => {
    calls.push({ sql, params });
    if (sql.includes("FROM roles")) return [[{ id: 9, organization_id: 3 }]];
    if (sql.includes("FROM permissions")) return [[
      { id: 21, permission_key: "members.view", permission_scope: "gym", gym_admin_default: 1 },
      { id: 22, permission_key: "members.directory_phone.view", permission_scope: "gym", gym_admin_default: 0 },
    ]];
    if (sql.includes("FROM role_permissions")) return [[
      { permission_id: 21, permission_key: "members.view" },
    ]];
    return [{ affectedRows: 1 }];
  } };
  const result = await syncGymAdminRolePermissions(connection, { organizationId: 3, roleId: 9 });
  assert.match(calls[0].sql, /name = 'Gym Admin'[\s\S]+is_system_role = 1/);
  assert.match(calls[1].sql, /WHERE permission_scope = 'gym'/);
  assert.doesNotMatch(calls[1].sql, /gym_admin_default/);
  assert.deepEqual(result.addedPermissionKeys, ["members.directory_phone.view"]);
  assert.deepEqual(calls[3].params, [9, 22]);
});

test("a custom role is never synchronized", async () => {
  const calls = [];
  const connection = { query: async (sql) => { calls.push(sql); return [[]]; } };
  await assert.rejects(syncGymAdminRolePermissions(connection, { organizationId: 3, roleId: 10 }), /System Gym Admin role not found/);
  assert.equal(calls.length, 1);
});
