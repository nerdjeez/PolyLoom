-- Oracle Q4 (ground truth DuckDB; view orders/customer_ext)
SELECT
  ce.segment          AS "customer.segment",
  o.o_orderpriority   AS "order.priority",
  SUM(o.o_totalprice) AS "revenue",
  COUNT(*)            AS "order_count"
FROM orders o
JOIN customer_ext ce ON ce.customer_id = o.o_custkey
WHERE o.o_totalprice > 300000
  AND o.o_orderpriority IN ('1-URGENT', '2-HIGH')
GROUP BY 1, 2
ORDER BY "revenue" DESC, "customer.segment" ASC, "order.priority" ASC
LIMIT 10;
