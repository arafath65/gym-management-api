-- Apply only to gym_management_db after verifying the deployment backup.
-- Gym Owner and Gym Admin both use the organization system Gym Admin role.
START TRANSACTION;

INSERT INTO permissions
  (permission_key, module_name, permission_scope, description, gym_admin_default)
VALUES
  ('members.directory_phone.view', 'Members', 'gym',
   'View full phone numbers in Member Directory, PDF and Excel', 1)
ON DUPLICATE KEY UPDATE
  description = IF(permissions.permission_scope = 'gym',
                   'View full phone numbers in Member Directory, PDF and Excel',
                   permissions.description);

UPDATE permissions
SET gym_admin_default = 1
WHERE permission_scope = 'gym' AND gym_admin_default <> 1;

INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id
FROM roles r
CROSS JOIN permissions p
WHERE r.name = 'Gym Admin' AND r.is_system_role = 1
  AND r.organization_id IS NOT NULL
  AND p.permission_scope = 'gym'
  AND NOT EXISTS (
    SELECT 1 FROM role_permissions rp
    WHERE rp.role_id = r.id AND rp.permission_id = p.id
  );

COMMIT;
