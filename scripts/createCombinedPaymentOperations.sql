-- INNOVEX GYM MANAGEMENT
-- Combined payment operation registry.
--
-- Apply only during the approved release deployment.
-- Does not delete or modify existing financial records.

CREATE TABLE member_combined_payment_operations (
    organization_id BIGINT UNSIGNED NOT NULL,

    operation_key CHAR(36)
        CHARACTER SET ascii COLLATE ascii_bin NOT NULL,

    member_id BIGINT UNSIGNED NOT NULL,

    branch_id BIGINT UNSIGNED NOT NULL,

    request_hash CHAR(64)
        CHARACTER SET ascii COLLATE ascii_bin NOT NULL,

    state ENUM(
        'pending',
        'committed',
        'cancelled'
    ) NOT NULL,

    receipt_json JSON DEFAULT NULL,

    created_at DATETIME NOT NULL
        DEFAULT CURRENT_TIMESTAMP,

    updated_at DATETIME NOT NULL
        DEFAULT CURRENT_TIMESTAMP
        ON UPDATE CURRENT_TIMESTAMP,

    PRIMARY KEY (
        organization_id,
        operation_key
    ),

    KEY ix_combined_operation_member (
        organization_id,
        member_id
    ),

    KEY ix_combined_operation_branch (
        organization_id,
        branch_id
    ),

    CONSTRAINT fk_combined_operation_member
        FOREIGN KEY (
            organization_id,
            member_id
        )
        REFERENCES members (
            organization_id,
            id
        )
        ON DELETE RESTRICT,

    CONSTRAINT fk_combined_operation_branch
        FOREIGN KEY (
            organization_id,
            branch_id
        )
        REFERENCES branches (
            organization_id,
            id
        )
        ON DELETE RESTRICT,

    CONSTRAINT chk_combined_operation_receipt
        CHECK (
            (
                state = 'committed'
                AND receipt_json IS NOT NULL
            )
            OR
            (
                state IN ('pending', 'cancelled')
                AND receipt_json IS NULL
            )
        )
) ENGINE=InnoDB
  DEFAULT CHARSET=utf8mb4
  COLLATE=utf8mb4_unicode_ci;