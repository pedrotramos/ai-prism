### Fixed

- **More faithful Costs page.** The footer shows the version/commit of the running build and the installation's cost
  tag; the AI part is labeled as an estimate at list price and the notice that untagged Lakebase
  is left out appears when applicable. Each installation can have its own tag value
  (`AI_PRISM_COST_TAG`, default = app name) and Lakebase Autoscaling is attributed by the UIDs of the app's own project and branch
  (`AI_PRISM_LAKEBASE_PROJECT_ID` / `AI_PRISM_LAKEBASE_BRANCH_ID`, or resolved at runtime by the
  Lakebase API; without the branch Lakebase is not counted, never the whole project; Provisioned: `AI_PRISM_LAKEBASE_INSTANCE_ID`). Billing, which is account-wide,
  is now restricted to the app's workspace. The untagged-Lakebase notice only goes away when it is identified. Regression test: the AI cost allocated per endpoint-day never exceeds
  the endpoint's cost.
  Without a valid `DATABRICKS_WORKSPACE_ID` the infrastructure is not queried (fail closed) and the page warns.
