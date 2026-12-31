-- Bookeeper schema（幂等，应用每次启动都会执行一遍）

CREATE TABLE IF NOT EXISTS dict_items (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  kind VARCHAR(32) NOT NULL COMMENT 'customer / truck_model',
  scope VARCHAR(16) NOT NULL DEFAULT 'both' COMMENT 'pump / mixer / both',
  label VARCHAR(128) NOT NULL,
  sort_order INT NOT NULL DEFAULT 0,
  active TINYINT(1) NOT NULL DEFAULT 1,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uk_dict (kind, scope, label),
  KEY idx_dict_lookup (kind, scope, active)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS unit_prices (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  scope VARCHAR(16) NOT NULL COMMENT 'pump / mixer',
  customer_name VARCHAR(128) NOT NULL DEFAULT '*' COMMENT '* 表示默认',
  truck_model VARCHAR(64) NOT NULL DEFAULT '*' COMMENT '* 表示默认',
  price DECIMAL(12,2) NOT NULL DEFAULT 0,
  note VARCHAR(255) NOT NULL DEFAULT '',
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uk_price (scope, customer_name, truck_model)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS formula_settings (
  scope VARCHAR(16) NOT NULL,
  volume_formula VARCHAR(500) NOT NULL,
  amount_formula VARCHAR(500) NOT NULL,
  amount_decimals TINYINT UNSIGNED NOT NULL DEFAULT 2,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (scope)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS records (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  scope VARCHAR(16) NOT NULL COMMENT 'pump / mixer',
  entry_date DATE NULL COMMENT '允许为空：历史遗留的未填日期记录',
  truck_model VARCHAR(64) NOT NULL DEFAULT '',
  customer_name VARCHAR(128) NOT NULL DEFAULT '',
  volume DECIMAL(12,3) NOT NULL DEFAULT 0,
  remark VARCHAR(1000) NOT NULL DEFAULT '',
  amount_override DECIMAL(12,2) NULL COMMENT '手动金额；为空时按公式计算',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_scope_date (scope, entry_date),
  KEY idx_customer (customer_name),
  KEY idx_model (truck_model),
  KEY idx_date (entry_date)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS pricing_versions (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  scope VARCHAR(16) NOT NULL COMMENT 'pump / mixer',
  previous_id INT UNSIGNED NOT NULL COMMENT '同类型上一版的 id，首版为 0',
  effective_from DATE NOT NULL,
  plan_json LONGTEXT NOT NULL CHECK (JSON_VALID(plan_json)),
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uk_pricing_previous (scope, previous_id),
  KEY idx_pricing_scope_id (scope, id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS accounts (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  username VARCHAR(128) NOT NULL,
  display_name VARCHAR(128) NOT NULL,
  role ENUM('admin', 'editor', 'viewer') NOT NULL,
  password_hash VARCHAR(512) NOT NULL,
  disabled BOOLEAN NOT NULL DEFAULT FALSE,
  must_change BOOLEAN NOT NULL DEFAULT TRUE,
  revision INT UNSIGNED NOT NULL DEFAULT 1,
  PRIMARY KEY (id),
  UNIQUE KEY uk_accounts_username (username)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS account_sessions (
  token_hash VARCHAR(128) NOT NULL,
  user_id INT UNSIGNED NOT NULL,
  device VARCHAR(512) NOT NULL,
  created_at BIGINT UNSIGNED NOT NULL,
  last_seen BIGINT UNSIGNED NOT NULL,
  expires_at BIGINT UNSIGNED NOT NULL,
  PRIMARY KEY (token_hash),
  KEY idx_sessions_user_expiry (user_id, expires_at),
  CONSTRAINT fk_sessions_account FOREIGN KEY (user_id) REFERENCES accounts (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

-- 成功批次保留编号回执，重试时只返回当时的结果，不重写或恢复已修改、删除的流水。
CREATE TABLE IF NOT EXISTS record_batch_receipts (
  account_id INT UNSIGNED NOT NULL,
  request_id CHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  rows_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  ids_json LONGTEXT NULL CHECK (JSON_VALID(ids_json)),
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (account_id, request_id),
  CONSTRAINT fk_record_batch_account FOREIGN KEY (account_id) REFERENCES accounts (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;
