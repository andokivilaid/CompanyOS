import http from 'k6/http';
import exec from 'k6/execution';
import { check } from 'k6';

// Fixed-resource reads: vary real negotiation, caller, origin and query. The
// spec is one immutable public document, not a surrogate for tenant reads.
const paths = {spec:'/v1/openapi.json', docs:'/v1/docs', live:'/health/live', v1live:'/v1/health/live'};
const routes = __ENV.ROUTE === 'mixed' ? Object.keys(paths) : [__ENV.ROUTE];
const scenarios = {};
const thresholds = {http_req_failed:['rate==0'], checks:['rate==1'], dropped_iterations:['count==0']};
for (const name of routes) {
  if (!Object.hasOwn(paths, name)) throw Error('Unknown fixture');
  const rate = name === 'spec' ? 12 : 60;
  scenarios[name] = {executor:'constant-arrival-rate', rate, timeUnit:'1s', duration:__ENV.DURATION || '30s', preAllocatedVUs:12};
  thresholds[`http_req_duration{scenario:${name}}`] = ['p(99)>=0'];
  thresholds[`http_req_failed{scenario:${name}}`] = ['rate==0'];
}
export const options = { scenarios, thresholds, maxRedirects:0, discardResponseBodies:true,
  summaryTrendStats:['med','p(95)','p(99)','count'], systemTags:['scenario','name','method','status','expected_response','error_code'] };
export default function () {
  const {name, iterationInTest:i} = exec.scenario;
  const headers = { 'Accept-Encoding': ['gzip, deflate, br','gzip','deflate','identity','gzip, br'][i % 5],
    'User-Agent': ['Kortix-SDK/fixture','Mozilla/5.0','curl/8.9'][i % 3] };
  if (i % 4 === 1) headers.Authorization = 'Bearer fixture-alice';
  if (i % 4 === 2) headers.Authorization = 'Bearer fixture-bob';
  if (i % 7 === 0) headers.Origin = 'http://127.0.0.1:3000';
  const res = http.get(`http://127.0.0.1:37419${paths[name]}?v=${i}`, {headers,tags:{name:paths[name]}});
  check(res, {'ok':r=>r.status === 200});
}
