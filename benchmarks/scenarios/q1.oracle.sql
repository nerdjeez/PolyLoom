-- Oracle Q1 (ground truth DuckDB; view `customer` dibuat oleh scripts/datasets/build_oracles.ts)
SELECT
  c_custkey  AS "customer.customer_id",
  c_name     AS "customer.name",
  c_mktsegment AS "customer.market_segment",
  c_acctbal  AS "customer.acctbal",
  c_nationkey AS "customer.nation_id"
FROM customer
WHERE c_mktsegment = 'BUILDING' AND c_acctbal > 1000
ORDER BY c_acctbal DESC, c_custkey ASC
LIMIT 100;
