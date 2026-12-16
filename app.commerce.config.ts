import { defineConfig } from "@adobe/aio-commerce-lib-app/config";

export default defineConfig({
  metadata: {
    id: "customer-welcome-notifier",
    displayName: "Customer Welcome Notifier",
    description: "Notifies an external, merchant-configurable welcome service with the customer's email and creation timestamp whenever a new customer account is created in Commerce.",
    version: "1.2.0",
    // Stage deploys apply the upgrade plan inside the reviewer-gated pipeline and wait for the result.
    upgradeMode: "auto",
  },
  adminUi: {
    customer: {
      massActions: [
        {
          id: "welcome_history_view",
          type: "view",
          label: "View welcome delivery history",
          title: "Welcome delivery history",
          description: "Shows welcome-notification attempts for the selected customer (no PII).",
          path: "#/welcome-history",
          selectionLimit: 1,
          aclProtected: true,
        },
      ],
    },
  },
  installation: {
    customInstallationSteps: [
      {
        name: "setup-welcome-history",
        description: "Creates the welcome_delivery_history collection indexes in Database Storage (idempotent).",
        script: "./scripts/setup-welcome-history.ts",
      },
    ],
  },
  businessConfig: {
    schema: [
      {
        name: "welcome_service_url",
        type: "url",
        label: "Welcome Service URL",
        description: "Capture-session endpoint used to notify the welcome service.",
        default: "https://aisenseapi.com/services/v1/webhook_capture",
      },
    ],
  },
  eventing: {
    commerce: [
      {
        provider: {
          label: "Customer Welcome Events",
          description: "Routes customer account saves to the welcome notifier.",
        },
        events: [
          {
            name: "observer.customer_save_commit_after",
            label: "Customer Saved",
            description: "Notify the welcome service only for new customer accounts.",
            fields: [{ name: "id" }, { name: "email" }, { name: "created_at" }, { name: "updated_at" }],
            runtimeActions: ["welcome-notifier/notify-customer-welcome"],
          },
        ],
      },
    ],
  },
});
