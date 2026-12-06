-- Oracle Q2 (ground truth DuckDB; view customer/orders/customer_ext/order_ext)
SELECT
  c.c_custkey    AS "customer.customer_id",
  c.c_name       AS "customer.name",
  ce.email       AS "customer.email",
  ce.segment     AS "customer.segment",
  o.o_orderkey   AS "order.order_id",
  o.o_totalprice AS "order.total",
  oe.status      AS "order.status"
FROM orders o
JOIN customer c      ON c.c_custkey = o.o_custkey
JOIN order_ext oe    ON oe.order_id = o.o_orderkey
JOIN customer_ext ce ON ce.customer_id = c.c_custkey
WHERE o.o_totalprice > 300000
  AND ce.segment = 'retail'
  AND oe.status IN ('paid', 'shipped')
ORDER BY o.o_totalprice DESC, o.o_orderkey ASC
LIMIT 100;
