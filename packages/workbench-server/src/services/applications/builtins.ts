import type { BuiltinApplication } from "@ontomato/contracts/platform-identity";

const taskTriggerNames = {
  "en": "Task triggers",
  "zh-CN": "任务触发",
  "zh-TW": "任務觸發",
  "ja": "タスクトリガー",
  "de": "Aufgabenauslöser",
  "fr": "Déclencheurs de tâches",
  "it": "Trigger delle attività",
  "ar": "مشغّلات المهام",
};

export const opsDiagnosisPath = "/ops/diagnosis";

const agentPlatformNames = { en: "Agent platform", "zh-CN": "智能体平台" };

export const workbenchApplications: BuiltinApplication[] = [
  {
    id: "application-gallery", kind: "native", rail: "top", category: "business", sort: 2,
    entry: { entryKey: "application-gallery", path: "/applications", renderer: "application-gallery", home: "/applications" },
    scheduleAdapter: null, allowStandalone: false,
    framePanelId: "builtin-product-platform-frame",
    declaration: {
      names: { en: "Application gallery", "zh-CN": "应用广场" },
      descriptions: { en: "Discover applications and pin shortcuts to your personal workspace", "zh-CN": "发现应用，并将常用入口固定到个人工作台" },
      icon: "gallery", groups: [],
      panelUses: [{
        id: "application-gallery",
        pageKey: "application-gallery",
        panelId: "builtin-product-application-gallery",
        "defaultAgent": { "kind": "preset", "agentKind": "regular" },
        path: "/applications",
        icon: "gallery",
        names: {
          en: "Application gallery",
          "zh-CN": "应用广场",
          "zh-TW": "應用廣場",
          ja: "アプリギャラリー",
          de: "Anwendungsgalerie",
          fr: "Galerie d'applications",
          it: "Galleria applicazioni",
          ar: "معرض التطبيقات",
        },
        descriptions: {
          en: "Discover applications and pin shortcuts to your personal workspace",
          "zh-CN": "发现应用，并将常用入口固定到个人工作台",
        },
      }],
    },
  },
  {
    "id": "home",
    "kind": "native",
    "rail": "top",
    "category": "business",
    "sort": 0,
    "entry": {
      "entryKey": "home",
      "path": "/home",
      "renderer": "home",
      "home": "/home"
    },
    "scheduleAdapter": null,
    "allowStandalone": false,
    "framePanelId": "builtin-product-platform-frame",
    "declaration": {
      "names": {
        "en": "Personal workspace",
        "zh-CN": "个人工作台"
      },
      "descriptions": {
        "en": "Your apps, agents and dashboards",
        "zh-CN": "常用应用、智能体与我的仪表盘"
      },
      "icon": "home",
      "groups": [],
      "panelUses": [{
        "id": "home",
        "pageKey": "home",
        "panelId": "builtin-product-personal-workspace",
        "defaultAgent": { "kind": "preset", "agentKind": "regular" },
        "path": "/home",
        "pageComposer": "none",
        "icon": "home",
        "names": {
          "en": "Personal workspace",
          "zh-CN": "个人工作台",
          "zh-TW": "個人工作台",
          "ja": "パーソナルワークスペース",
          "de": "Persönlicher Arbeitsbereich",
          "fr": "Espace personnel",
          "it": "Area personale",
          "ar": "مساحة العمل الشخصية"
        },
        "descriptions": {
          "en": "Your apps, agents, dashboards, tasks and recent work",
          "zh-CN": "常用应用、智能体、仪表盘、任务与最近访问"
        }
      }, {
        "id": "home-object-detail-body",
        "pageKey": "home-object-detail-body",
        "names": {
          "en": "Object detail body",
          "zh-CN": "对象详情内容",
          "zh-TW": "物件詳情內容",
          "ja": "オブジェクト詳細本体",
          "de": "Objektdetail-Inhalt",
          "fr": "Contenu du détail d'objet",
          "it": "Corpo dettaglio oggetto",
          "ar": "محتوى تفاصيل الكائن"
        },
        "inMenu": false,
        "panelId": "builtin-product-object-detail-body",
        "defaultAgent": { "kind": "preset", "agentKind": "regular" },
        "path": "/home/object-detail",
      }]
    }
  },
  {
    "id": "agents",
    "kind": "native",
    "rail": "top",
    "category": "business",
    "sort": 10,
    "entry": {
      "entryKey": "agents",
      "path": "/agents",
      "renderer": "agents",
      "home": "/agents/chat"
    },
    "scheduleAdapter": "java:agents",
    "allowStandalone": false,
    "declaration": {
      "names": agentPlatformNames,
      "descriptions": {
        "en": "Chat with an agent and get answers, analysis and reports from your data",
        "zh-CN": "与智能体对话，基于数据获得回答、分析和报告"
      },
      "icon": "agents",
      "groups": [],
      "panelUses": [{
        "id": "agents",
        "pageKey": "agents",
        "path": "/agents/chat",
        "panelId": "builtin-product-agents-conversation",
        "inputs": {
          "diagnosisPath": { "literal": opsDiagnosisPath },
          "sessionApplicationId": { "literal": "agents" },
        },
        "pageComposer": "none",
        "names": agentPlatformNames,
      }, {
        "id": "agents-agent-settings",
        "pageKey": "agents-agent-settings",
        "names": {
          "en": "Agent settings",
          "zh-CN": "智能体设置",
          "zh-TW": "智慧體設定",
          "ja": "エージェント設定",
          "de": "Agent-Einstellungen",
          "fr": "Paramètres des agents",
          "it": "Impostazioni agenti",
          "ar": "إعدادات الوكيل"
        },
        "inMenu": false,
        "panelId": "builtin-product-agent-settings",
        "path": "/agents/settings",
        "inputs": { "detailPath": { "literal": "/agents/settings/detail" } },
      }, {
        "id": "agents-agent-detail",
        "pageKey": "agents-agent-detail",
        "names": {
          "en": "Agent detail",
          "zh-CN": "智能体详情",
          "zh-TW": "智慧體詳情",
          "ja": "エージェント詳細",
          "de": "Agent-Details",
          "fr": "Détail de l'agent",
          "it": "Dettaglio agente",
          "ar": "تفاصيل الوكيل"
        },
        "inMenu": false,
        "panelId": "builtin-product-agent-detail",
        "path": "/agents/settings/detail",
        "inputs": { "catalogPath": { "literal": "/agents/settings" } },
      }],
    }
  },
  {
    "id": "dashboards",
    "kind": "native",
    "rail": "top",
    "category": "business",
    "sort": 20,
    "entry": {
      "entryKey": "dashboards",
      "path": "/dashboards",
      "renderer": "dashboards",
      "home": "/dashboards"
    },
    "scheduleAdapter": null,
    "allowStandalone": false,
    "framePanelId": "builtin-product-platform-frame",
    "declaration": {
      "names": {
        "en": "Dashboards",
        "zh-CN": "仪表盘"
      },
      "descriptions": {
        "en": "Build and review dashboards of your charts and metrics",
        "zh-CN": "制作和查看由图表、指标组成的仪表盘"
      },
      "icon": "dashboards",
      "groups": [],
      "panelUses": [{
        "id": "dashboards-main",
        "pageKey": "dashboards",
        "panelId": "builtin-product-dashboards",
        "defaultAgent": { "kind": "preset", "agentKind": "regular" },
        "path": "/dashboards",
        "icon": "dashboards",
        "names": {
          "en": "Dashboards",
          "zh-CN": "仪表盘",
          "zh-TW": "儀表板",
          "ja": "ダッシュボード",
          "de": "Dashboards",
          "fr": "Tableaux de bord",
          "it": "Dashboard",
          "ar": "لوحات المعلومات"
        },
        "descriptions": {
          "en": "Build and review dashboards of your charts and metrics",
          "zh-CN": "制作和查看由图表、指标组成的仪表盘",
          "zh-TW": "建立並檢視由圖表與指標組成的儀表板",
          "ja": "チャートと指標のダッシュボードを作成・閲覧します",
          "de": "Erstellen und prüfen Sie Dashboards aus Ihren Diagrammen und Kennzahlen",
          "fr": "Créez et consultez vos tableaux de bord de graphiques et d'indicateurs",
          "it": "Crea e consulta dashboard con i tuoi grafici e indicatori",
          "ar": "أنشئ وراجع لوحات المعلومات الخاصة بالمخططات والمؤشرات"
        }
      }]
    }
  },
  {
    "id": "schedules",
    "kind": "native",
    "rail": "top",
    "category": "business",
    "sort": 30,
    "entry": {
      "entryKey": "schedules",
      "path": "/schedules",
      "renderer": "schedules",
      "home": "/schedules"
    },
    "scheduleAdapter": null,
    "allowStandalone": false,
    "framePanelId": "builtin-product-platform-frame",
    "declaration": {
      "names": taskTriggerNames,
      "descriptions": {
        "en": "Run analyses and reports on a recurring schedule",
        "zh-CN": "按周期自动运行分析与报告"
      },
      "icon": "schedule",
      "groups": [],
      "panelUses": [{
        "id": "schedules-tasks",
        "pageKey": "schedules",
        "panelId": "builtin-product-scheduled-tasks",
        "path": "/schedules",
        "icon": "schedule",
        "inputs": { "schedulesApplication": { "literal": { "className": "platform:Application", "primaryKey": "schedules" } } },
        "names": taskTriggerNames,
        "descriptions": {
          "en": "Schedule application tasks and review their execution history",
          "zh-CN": "配置各应用的定时任务，查看执行记录与结果"
        }
      }]
    }
  },
  {
    "id": "operations",
    "kind": "native",
    "rail": "apps",
    "category": "admin",
    "sort": 30,
    "entry": {
      "entryKey": "operations",
      "path": "/ops",
      "renderer": "operations",
      "home": "/ops/diagnosis"
    },
    "scheduleAdapter": "workbench:operations",
    "allowStandalone": false,
    "declaration": {
      "names": {
        "en": "Operations diagnosis",
        "zh-CN": "运维诊断",
        "zh-TW": "維運診斷",
        "ja": "運用診断",
        "de": "Betriebsdiagnose",
        "fr": "Diagnostic opérationnel",
        "it": "Diagnostica operativa",
        "ar": "تشخيص العمليات"
      },
      "descriptions": {
        "en": "Diagnose agent and service failures",
        "zh-CN": "诊断智能体与服务故障"
      },
      "icon": "diagnosis",
      "includePlatformAgentsInChat": false,
      "groups": [
        {
          "key": "autotest",
          "sort": 1,
          "names": {
            "en": "Automatic tests",
            "zh-CN": "自动测试",
            "zh-TW": "自動測試",
            "ja": "自動テスト",
            "de": "Automatische Tests",
            "fr": "Tests automatiques",
            "it": "Test automatici",
            "ar": "الاختبارات التلقائية"
          }
        }
      ],
      "panelUses": [{
        "id": "ops-diagnosis",
        "pageKey": "ops-diagnosis",
        "names": {
          "en": "New chat",
          "zh-CN": "新对话",
          "zh-TW": "新對話",
          "ja": "新しいチャット",
          "de": "Neuer Chat",
          "fr": "Nouvelle discussion",
          "it": "Nuova chat",
          "ar": "محادثة جديدة"
        },
        "descriptions": {
          "en": "Describe symptoms, or paste a Turn Key…",
          "zh-CN": "描述现象，或贴上 Turn Key…",
          "zh-TW": "描述現象，或貼上 Turn Key…",
          "ja": "事象を入力、または Turn Key を貼り付け…",
          "de": "Symptome beschreiben oder Turn Key einfügen…",
          "fr": "Décrivez les symptômes ou collez une clé Turn…",
          "it": "Descrivi i sintomi o incolla una Turn Key…",
          "ar": "صف الأعراض أو الصق مفتاح Turn…"
        },
        "kind": "frame-conversation",
        "defaultAgent": { "kind": "preset", "agentKind": "ops-diagnosis" },
        "path": opsDiagnosisPath,
      }, {
        "id": "ops-turn-evidence",
        "pageKey": "ops-turn-evidence",
        "panelId": "builtin-product-ops-turn-evidence",
        "path": "/ops/turn",
        "icon": "file-search",
        "names": {
          "en": "Turn evidence",
          "zh-CN": "Turn 取证",
          "zh-TW": "Turn 取證",
          "ja": "Turn エビデンス",
          "de": "Turn-Belege",
          "fr": "Preuves de tour",
          "it": "Evidenze turno",
          "ar": "أدلة الجولة"
        },
        "descriptions": {
          "en": "Inspect captured turn evidence workspaces, artifacts, retention, and downloads",
          "zh-CN": "查看已采集的 Turn 取证工作区、产物文件、保留状态与导出下载"
        }
      }, {
        "id": "ops-test-run",
        "pageKey": "ops-test-run",
        "panelId": "builtin-product-ops-test-run",
        "path": "/ops/test",
        "groupKey": "autotest",
        "icon": "flask-conical",
        "names": {
          "en": "Test Execution",
          "zh-CN": "测试执行",
          "zh-TW": "測試執行",
          "ja": "テスト実行",
          "de": "Testausführung",
          "fr": "Exécution des tests",
          "it": "Esecuzione test",
          "ar": "تنفيذ الاختبار"
        },
        "descriptions": {
          "en": "Run automated test suites and follow live execution progress",
          "zh-CN": "执行自动测试批次并实时观察测试进度与日志"
        }
      }, {
        "id": "ops-autotest-results",
        "pageKey": "ops-autotest-results",
        "panelId": "builtin-product-ops-autotest-results",
        "path": "/ops/results",
        "groupKey": "autotest",
        "icon": "flask-conical",
        "inputs": { "caseDetailPath": { "literal": "/ops/autotest/case" } },
        "names": {
          "en": "Test results",
          "zh-CN": "测试结果",
          "zh-TW": "測試結果",
          "ja": "テスト結果",
          "de": "Testergebnisse",
          "fr": "Résultats de test",
          "it": "Risultati test",
          "ar": "نتائج الاختبار"
        },
        "descriptions": {
          "en": "Review autotest runs, accuracy summaries, case verdicts, retention, and downloads",
          "zh-CN": "查看自动测试批次汇总、用例评估结论、保留状态与导出下载"
        }
      }, {
        "id": "ops-autotest-case-artifact",
        "pageKey": "ops-autotest-case-artifact",
        "names": {
          "en": "Autotest case artifact",
          "zh-CN": "自动测试产物",
          "zh-TW": "自動測試產物",
          "ja": "自動テスト成果物",
          "de": "Autotest-Fallartefakt",
          "fr": "Artefact de test automatique",
          "it": "Artefatto caso di autotest",
          "ar": "مخرجات حالة الاختبار الآلي"
        },
        "inMenu": false,
        "panelId": "builtin-product-ops-autotest-case-artifact",
        "path": "/ops/autotest/case",
        "groupKey": "autotest",
      }, {
        "id": "ops-autotest-cases",
        "pageKey": "ops-autotest-cases",
        "panelId": "builtin-product-ops-autotest-cases",
        "path": "/ops/cases",
        "groupKey": "autotest",
        "icon": "flask-conical",
        "names": {
          "en": "Test cases",
          "zh-CN": "测试用例",
          "zh-TW": "測試用例",
          "ja": "テストケース",
          "de": "Testfälle",
          "fr": "Cas de test",
          "it": "Casi di test",
          "ar": "حالات الاختبار"
        },
        "descriptions": {
          "en": "Create, import, edit, and delete autotest case sets in form or JSON mode",
          "zh-CN": "新建、导入、表单/JSON 双视图编辑与删除自动测试用例集"
        }
      }, {
        "id": "ops-live-logs",
        "pageKey": "ops-live-logs",
        "panelId": "builtin-product-ops-live-logs",
        "path": "/ops/live-logs",
        "icon": "activity",
        "names": {
          "en": "Live logs",
          "zh-CN": "实时日志",
          "zh-TW": "即時日誌",
          "ja": "リアルタイムログ",
          "de": "Live-Protokolle",
          "fr": "Journaux en direct",
          "it": "Log in tempo reale",
          "ar": "السجلات الحية"
        },
        "descriptions": {
          "en": "Stream and inspect live service logs for operations troubleshooting",
          "zh-CN": "实时查看与筛选服务运行日志，辅助排障定位"
        }
      }, {
        "id": "ops-dsl-console",
        "pageKey": "ops-dsl-console",
        "panelId": "builtin-product-ops-dsl-console",
        "path": "/ops/dsl",
        "icon": "square-terminal",
        "names": {
          "en": "DSL execution",
          "zh-CN": "DSL 执行",
          "zh-TW": "DSL 執行",
          "ja": "DSL 実行",
          "de": "DSL-Ausführung",
          "fr": "Exécution DSL",
          "it": "Esecuzione DSL",
          "ar": "تنفيذ DSL"
        },
        "descriptions": {
          "en": "Edit and execute read-only DSL queries against the current domain",
          "zh-CN": "编写并执行当前域的只读 DSL 查询，查看表格与原始响应结果"
        }
      }, {
        "id": "ops-knowledge",
        "pageKey": "ops-knowledge",
        "panelId": "builtin-product-ops-knowledge",
        "path": "/ops/knowledge",
        "icon": "book-open",
        "names": {
          "en": "Operations knowledge",
          "zh-CN": "运维知识",
          "zh-TW": "維運知識",
          "ja": "運用ナレッジ",
          "de": "Betriebswissen",
          "fr": "Connaissances d'exploitation",
          "it": "Conoscenze operative",
          "ar": "معرفة التشغيل"
        },
        "descriptions": {
          "en": "Browse operations diagnosis knowledge documents and cross-document references",
          "zh-CN": "浏览运维诊断知识文档与文内关联说明"
        }
      }, {
        "id": "user-feedback",
        "pageKey": "user-feedback",
        "panelId": "builtin-product-feedback",
        "defaultAgent": { "kind": "preset", "agentKind": "knowledge-governance" },
        "path": "/ops/feedback",
        "icon": "thumbs-up",
        "names": {
          "en": "User feedback",
          "zh-CN": "用户反馈",
          "zh-TW": "使用者回饋",
          "ja": "ユーザーフィードバック",
          "de": "Nutzerfeedback",
          "fr": "Retours des utilisateurs",
          "it": "Feedback degli utenti",
          "ar": "ملاحظات المستخدمين"
        },
        "descriptions": {
          "en": "Ratings and comments users give on query and analysis results",
          "zh-CN": "用户对问答与分析结果的评价和留言"
        }
      }]
    }
  },
  {
    "id": "app-builder",
    "kind": "native",
    "rail": "apps",
    "category": "build",
    "sort": 1,
    "entry": {
      "entryKey": "app-builder",
      "path": "/app-builder",
      "renderer": "app-builder",
      "home": "/app-builder"
    },
    "scheduleAdapter": null,
    "allowStandalone": false,
    "framePanelId": "builtin-product-platform-frame",
    "declaration": {
      "names": {
        "en": "App builder",
        "zh-CN": "应用构建"
      },
      "descriptions": {
        "en": "Build and publish applications from conversations",
        "zh-CN": "通过对话构建并发布应用"
      },
      "icon": "builder",
      "groups": [
        {
          "key": "entry",
          "names": {
            "en": "Application entry",
            "zh-CN": "应用入口"
          },
          "sort": 0
        }
      ],
      "panelUses": [
        {
          "id": "app-builder",
          "pageKey": "app-builder",
          "panelId": "builtin-product-app-builder",
          "path": "/app-builder",
          "icon": "builder",
          "pageComposer": "none",
          "names": {
            "en": "App builder",
            "zh-CN": "应用构建",
            "zh-TW": "應用構建",
            "ja": "アプリ構築",
            "de": "App-Builder",
            "fr": "Constructeur d'applications",
            "it": "Generatore di app",
            "ar": "منشئ التطبيقات"
          },
          "descriptions": {
            "en": "Build and publish applications from conversations",
            "zh-CN": "通过对话构建并发布应用"
          }
        }
      ]
    }
  }
];
