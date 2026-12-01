CREATE TABLE IF NOT EXISTS feed_events (
  seq BIGSERIAL PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('market', 'wallet', 'bid-received', 'bid-sent', 'saga', 'alert')),
  type TEXT NOT NULL,
  cycle_id TEXT,
  ref TEXT,
  data JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS idx_feed_events_created ON feed_events (created_at);

CREATE OR REPLACE FUNCTION feed_publish(p_kind TEXT, p_type TEXT, p_cycle TEXT, p_ref TEXT, p_data JSONB) RETURNS VOID
LANGUAGE plpgsql AS $$
DECLARE v_seq BIGINT;
BEGIN
  INSERT INTO feed_events (kind, type, cycle_id, ref, data) VALUES (p_kind, p_type, p_cycle, p_ref, p_data)
  RETURNING seq INTO v_seq;
  PERFORM pg_notify('feed', v_seq::text);
END $$;

CREATE OR REPLACE FUNCTION feed_from_market() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM feed_publish('market', NEW.type, NEW.cycle_id, NEW.offer_id,
    jsonb_build_object('cityId', NEW.city_id, 'offerId', NEW.offer_id, 'data', NEW.payload -> 'data'));
  RETURN NULL;
END $$;
CREATE OR REPLACE TRIGGER feed_market AFTER INSERT ON market_feed
  FOR EACH ROW EXECUTE FUNCTION feed_from_market();

CREATE OR REPLACE FUNCTION feed_from_wallet() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM feed_publish('wallet', NEW.type, NEW.cycle_id, NEW.package_body ->> 'swapId', NEW.package_body);
  RETURN NULL;
END $$;
CREATE OR REPLACE TRIGGER feed_wallet AFTER INSERT ON events
  FOR EACH ROW WHEN (NEW.type LIKE 'swap-%') EXECUTE FUNCTION feed_from_wallet();

CREATE OR REPLACE FUNCTION feed_from_seller_bid() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.status = NEW.status THEN RETURN NULL; END IF;
  PERFORM feed_publish('bid-received', NEW.status, NEW.cycle_id, NEW.idpk::text,
    jsonb_build_object('offerId', NEW.offer_id, 'buyerCityId', NEW.buyer_city_id, 'quantity', NEW.requested_quantity,
      'pricePerEnergy', NEW.price_per_energy, 'reason', NEW.rejection_reason, 'swapId', NEW.swap_id));
  RETURN NULL;
END $$;
CREATE OR REPLACE TRIGGER feed_seller_bid AFTER INSERT OR UPDATE OF status ON seller_bids
  FOR EACH ROW EXECUTE FUNCTION feed_from_seller_bid();

CREATE OR REPLACE FUNCTION feed_from_buyer_bid() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.status = NEW.status THEN RETURN NULL; END IF;
  PERFORM feed_publish('bid-sent', NEW.status, NEW.cycle_id, NEW.idpk::text,
    jsonb_build_object('offerId', NEW.offer_id, 'sellerCityId', NEW.seller_city_id, 'quantity', NEW.quantity,
      'pricePerEnergy', NEW.price_per_energy, 'swapId', NEW.swap_id));
  RETURN NULL;
END $$;
CREATE OR REPLACE TRIGGER feed_buyer_bid AFTER INSERT OR UPDATE OF status ON buyer_bids
  FOR EACH ROW EXECUTE FUNCTION feed_from_buyer_bid();

CREATE OR REPLACE FUNCTION feed_from_saga() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.status = NEW.status THEN RETURN NULL; END IF;
  PERFORM feed_publish('saga', NEW.status, NEW.cycle_id, NEW.idpk,
    jsonb_build_object('role', NEW.role, 'offerId', NEW.offer_id, 'swapId', NEW.swap_id,
      'executionName', NEW.execution_name, 'reason', NEW.reason));
  RETURN NULL;
END $$;
CREATE OR REPLACE TRIGGER feed_saga AFTER INSERT OR UPDATE OF status ON saga_runs
  FOR EACH ROW EXECUTE FUNCTION feed_from_saga();
