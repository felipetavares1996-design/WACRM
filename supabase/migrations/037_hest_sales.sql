-- 037_hest_sales.sql
-- Store HEST sales received via webhook and link them to contacts when possible.

CREATE TABLE IF NOT EXISTS sales (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  account_id UUID NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  order_id TEXT NOT NULL,
  status TEXT,
  payment_method TEXT,
  amount BIGINT,
  currency TEXT,

  customer_name TEXT,
  customer_email TEXT,
  customer_phone TEXT,
  customer_phone_normalized TEXT,

  product_name TEXT,
  contact_id UUID REFERENCES contacts(id) ON DELETE SET NULL,
  ctwa_clid TEXT,

  raw_payload JSONB NOT NULL,

  UNIQUE(account_id, order_id)
);

CREATE INDEX IF NOT EXISTS idx_sales_account_created_at
  ON sales(account_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_sales_contact_id
  ON sales(contact_id);

CREATE INDEX IF NOT EXISTS idx_sales_order_id
  ON sales(order_id);

CREATE INDEX IF NOT EXISTS idx_sales_customer_phone_normalized
  ON sales(customer_phone_normalized);
