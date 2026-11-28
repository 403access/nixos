import type { SidebarsConfig } from "@docusaurus/plugin-content-docs";

const sidebars: SidebarsConfig = {
  docs: [
    "intro",
    {
      type: "category",
      label: "Getting started",
      collapsed: false,
      items: [
        "guides/quickstart",
        "guides/configuration",
        "guides/deployment",
        "guides/pipeline-studio",
      ],
    },
    {
      type: "category",
      label: "Benchmarking",
      collapsed: false,
      items: [
        "benchmarking/methodology",
        "benchmarking/references",
        "benchmarking/metrics",
        "benchmarking/strategies",
        "benchmarking/interpreting",
      ],
    },
    {
      type: "category",
      label: "Engines",
      collapsed: false,
      items: [
        "engines/index",
        "engines/tesseract",
        "engines/ocria",
        "engines/minicpm",
        "engines/unlimited-ocr",
      ],
    },
    {
      type: "category",
      label: "Reference",
      items: [
        "reference/architecture",
        "reference/api",
        "reference/cli",
        "reference/data-model",
      ],
    },
    {
      type: "category",
      label: "Operations",
      items: ["guides/security", "guides/troubleshooting", "contributing"],
    },
  ],
};

export default sidebars;
