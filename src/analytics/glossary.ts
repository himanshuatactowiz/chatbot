// Group meanings ("under development" = two statuses) and time words live in concepts.ts.
export { CONCEPTS } from './concepts.js';

/**
 * Business vocabulary: for low-cardinality fields, the plain-English ways people refer to each stored value.
 * Embeddings are weak on abbreviations (TL, ATL, QATL), so these are matched first; embeddings cover the rest.
 * Keyed by Mongo field path -> stored value -> synonyms.
 */
export const GLOSSARY: Record<string, Record<string, string[]>> = {
  role: {
    TL: ['team lead', 'team leader', 'team leads', 'tl', 'lead', 'leads', 'project lead'],
    ATL: ['assistant team lead', 'associate team lead', 'asst team lead', 'atl', 'deputy team lead', 'assistant lead'],
    QATL: ['qa team lead', 'qa lead', 'quality team lead', 'qatl', 'qa team leader', 'quality lead'],
    QA: ['quality analyst', 'quality assurance', 'tester', 'qa', 'qa analyst', 'qa engineer', 'qa team', 'testers'],
    Developer: ['developer', 'developers', 'dev', 'devs', 'programmer', 'engineer', 'python developer', 'coder', 'software engineer'],
    Manager: ['manager', 'managers', 'project manager', 'delivery manager'],
    Head: ['head', 'department head', 'vice president', 'vp', 'director'],
    Sales: ['sales', 'sales executive', 'business development', 'bd', 'bde', 'salesperson'],
    Admin: ['admin', 'administrator', 'administrators'],
    SuperAdmin: ['super admin', 'superadmin', 'super administrator', 'root admin'],
    Marketing: ['marketing', 'marketer', 'digital marketing'],
  },
  status: {
    submitted: ['submitted', 'completed', 'complete', 'done', 'delivered', 'finished', 'closed successfully'],
    Terminated: ['terminated', 'cancelled', 'canceled', 'closed', 'dropped', 'discontinued', 'aborted', 'not feasible'],
    'in-R&D': ['in r&d', 'in rnd', 'in research', 'research and development', 'under research', 'r&d stage'],
    'Under-Development': ['under development', 'in development', 'developing', 'being built', 'being developed', 'wip'],
    'On-Hold': ['on hold', 'paused', 'held', 'suspended', 'hold', 'stalled'],
    pending: ['pending', 'not started', 'waiting', 'queued', 'yet to start'],
    // "late/overdue/behind schedule" are about the target date, not this status: see OVERDUE_PHRASES in concepts.ts.
    delayed: ['status delayed'],
    ReviewPending: ['review pending', 'awaiting review', 'pending review', 'under review', 'to be reviewed', 'waiting for review', 'in review', 'waiting review', 'needs review'],
    'QA Fail': ['qa fail', 'qa failed', 'failed qa', 'failed quality check', 'qa rejected'],
    'QA Pending': ['qa pending', 'awaiting qa', 'pending qa', 'waiting for qa', 'in qa queue'],
    'QA Doubt': ['qa doubt', 'qa query', 'qa question', 'doubt'],
    'QA Running': ['qa running', 'qa in progress', 'being qaed', 'under qa'],
    'QA Pass': ['qa pass', 'qa passed', 'passed qa'],
    'Revised File': ['revised file', 'resubmitted', 'file revised', 'second version'],
    'in-progress': ['in progress', 'ongoing', 'working', 'being worked on'],
  },
  department: {
    'R&D': ['r&d', 'rnd', 'r and d', 'research and development', 'research'],
    Operations: ['operations', 'ops', 'operation', 'delivery'],
    Sales: ['sales', 'business development'],
    Marketing: ['marketing'],
  },
  typeOfPlatform: {
    web: ['web', 'website', 'websites', 'desktop', 'browser'],
    app: ['app', 'mobile', 'mobile app', 'android', 'ios', 'application'],
    'both (app & web)': ['both', 'app and web', 'web and app', 'web & app', 'app & web', 'hybrid', 'cross platform'],
  },
  typeOfDelivery: {
    api: ['api', 'apis', 'api delivery', 'rest api'],
    'data as a service': ['data as a service', 'daas', 'dataset', 'data delivery', 'data service', 'files', 'csv delivery'],
    'both(api & data as a service)': ['both', 'api and daas', 'api and data as a service', 'api & daas'],
    Dashboard: ['dashboard', 'dashboards', 'bi', 'reporting'],
  },
  taskType: {
    'Feasibility Check & Sample': ['feasibility', 'feasibility check', 'sample', 'feasibility and sample', 'feasibility check & sample', 'feasibility study'],
    'R&D': ['r&d', 'research', 'research and development'],
    POC: ['poc', 'proof of concept', 'pilot'],
    Dashboard: ['dashboard'],
  },
  qaOutcome: {
    'QA Pass': ['pass', 'passed', 'qa pass', 'approved', 'ok'],
    'QA Fail': ['fail', 'failed', 'qa fail', 'rejected'],
    'QA Doubt': ['doubt', 'qa doubt', 'unsure', 'query'],
  },
  'submission.complexity': {
    Low: ['low', 'easy', 'simple'],
    Medium: ['medium', 'moderate', 'average'],
    High: ['high', 'hard', 'difficult', 'complex'],
    'Very High': ['very high', 'very hard', 'extremely complex', 'toughest'],
  },
  complexity: {
    Low: ['low', 'easy', 'simple'],
    Medium: ['medium', 'moderate', 'average'],
    High: ['high', 'hard', 'difficult', 'complex'],
    'Very High': ['very high', 'very hard', 'extremely complex'],
  },
  industryType: {
    'E-Commerce': ['e-commerce', 'ecommerce', 'e commerce', 'online retail', 'online shopping', 'retail'],
    'Quick Commerce (Q-Commerce)': ['quick commerce', 'q-commerce', 'qcommerce', 'instant delivery', 'grocery delivery'],
    'Travel & Tourism': ['travel', 'tourism', 'travel and tourism', 'hotels', 'flights', 'airline'],
    'Food & Beverage': ['food', 'food and beverage', 'restaurants', 'f&b', 'beverage'],
    'Real Estate & Property': ['real estate', 'property', 'realty'],
    'Social Media & Networking': ['social media', 'social', 'networking'],
    'Government & Public Sector': ['government', 'public sector', 'govt'],
    'OTT & Media Streaming': ['ott', 'streaming', 'media', 'media streaming'],
    'Financial & Insurance Services': ['finance', 'financial', 'insurance', 'banking', 'fintech'],
  },
};
