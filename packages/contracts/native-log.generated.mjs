// Generated from HermesLogRecord by node packages/contracts/generate-native-log.mjs
"use strict";
export const validate = validate20;
export default validate20;
const schema31 = {"oneOf":[{"type":"object","properties":{"run_id":{"type":"string","pattern":"^run_[0-9a-f]{32}$"},"seq":{"type":"integer","minimum":0,"maximum":32767},"event":{"const":"message.delta"}},"required":["run_id","seq","event"],"additionalProperties":false},{"type":"object","properties":{"run_id":{"type":"string","pattern":"^run_[0-9a-f]{32}$"},"seq":{"type":"integer","minimum":0,"maximum":32767},"event":{"const":"tool.started"},"tool_call_id":{"type":"string","minLength":1,"maxLength":256,"pattern":"^[^\\u0000-\\u001f\\u007f-\\u009f]+$"},"tool":{"type":"string","pattern":"^[A-Za-z0-9_.:-]{1,128}$"}},"required":["run_id","seq","event","tool_call_id","tool"],"additionalProperties":false},{"type":"object","properties":{"run_id":{"type":"string","pattern":"^run_[0-9a-f]{32}$"},"seq":{"type":"integer","minimum":0,"maximum":32767},"event":{"const":"tool.completed"},"tool_call_id":{"type":"string","minLength":1,"maxLength":256,"pattern":"^[^\\u0000-\\u001f\\u007f-\\u009f]+$"},"tool":{"type":"string","pattern":"^[A-Za-z0-9_.:-]{1,128}$"},"error":{"type":"boolean"},"duration":{"type":"number","minimum":0,"maximum":604800}},"required":["run_id","seq","event","tool_call_id","error","duration"],"additionalProperties":false},{"type":"object","properties":{"run_id":{"type":"string","pattern":"^run_[0-9a-f]{32}$"},"seq":{"type":"integer","minimum":0,"maximum":32767},"event":{"const":"subagent.start"},"subagent_id":{"type":"string","pattern":"^[A-Za-z0-9_.:-]{1,128}$"}},"required":["run_id","seq","event","subagent_id"],"additionalProperties":false},{"type":"object","properties":{"run_id":{"type":"string","pattern":"^run_[0-9a-f]{32}$"},"seq":{"type":"integer","minimum":0,"maximum":32767},"event":{"const":"subagent.complete"},"subagent_id":{"type":"string","pattern":"^[A-Za-z0-9_.:-]{1,128}$"},"status":{"enum":["completed","failed","error","timeout","cancelled","unknown"]}},"required":["run_id","seq","event","subagent_id"],"additionalProperties":false}]};
const pattern4 = new RegExp("^run_[0-9a-f]{32}$", "u");
const pattern6 = new RegExp("^[^\\u0000-\\u001f\\u007f-\\u009f]+$", "u");
const pattern7 = new RegExp("^[A-Za-z0-9_.:-]{1,128}$", "u");
const func1 = value => { let count=0; for (const _ of value) count++; return count; };

function validate20(data, {instancePath="", parentData, parentDataProperty, rootData=data, dynamicAnchors={}}={}){
let vErrors = null;
let errors = 0;
const evaluated0 = validate20.evaluated;
if(evaluated0.dynamicProps){
evaluated0.props = undefined;
}
if(evaluated0.dynamicItems){
evaluated0.items = undefined;
}
const _errs0 = errors;
let valid0 = false;
let passing0 = null;
const _errs1 = errors;
if(errors === _errs1){
if(data && typeof data == "object" && !Array.isArray(data)){
let missing0;
if((((data.run_id === undefined) && (missing0 = "run_id")) || ((data.seq === undefined) && (missing0 = "seq"))) || ((data.event === undefined) && (missing0 = "event"))){
const err0 = {instancePath,schemaPath:"#/oneOf/0/required",keyword:"required",params:{missingProperty: missing0}};
if(vErrors === null){
vErrors = [err0];
}
else {
vErrors.push(err0);
}
errors++;
}
else {
const _errs3 = errors;
for(const key0 in data){
if(!(((key0 === "run_id") || (key0 === "seq")) || (key0 === "event"))){
const err1 = {instancePath,schemaPath:"#/oneOf/0/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key0}};
if(vErrors === null){
vErrors = [err1];
}
else {
vErrors.push(err1);
}
errors++;
break;
}
}
if(_errs3 === errors){
if(data.run_id !== undefined){
let data0 = data.run_id;
const _errs4 = errors;
if(errors === _errs4){
if(typeof data0 === "string"){
if(!pattern4.test(data0)){
const err2 = {instancePath:instancePath+"/run_id",schemaPath:"#/oneOf/0/properties/run_id/pattern",keyword:"pattern",params:{pattern: "^run_[0-9a-f]{32}$"}};
if(vErrors === null){
vErrors = [err2];
}
else {
vErrors.push(err2);
}
errors++;
}
}
else {
const err3 = {instancePath:instancePath+"/run_id",schemaPath:"#/oneOf/0/properties/run_id/type",keyword:"type",params:{type: "string"}};
if(vErrors === null){
vErrors = [err3];
}
else {
vErrors.push(err3);
}
errors++;
}
}
var valid1 = _errs4 === errors;
}
else {
var valid1 = true;
}
if(valid1){
if(data.seq !== undefined){
let data1 = data.seq;
const _errs6 = errors;
if(!(((typeof data1 == "number") && (!(data1 % 1) && !isNaN(data1))) && (isFinite(data1)))){
const err4 = {instancePath:instancePath+"/seq",schemaPath:"#/oneOf/0/properties/seq/type",keyword:"type",params:{type: "integer"}};
if(vErrors === null){
vErrors = [err4];
}
else {
vErrors.push(err4);
}
errors++;
}
if(errors === _errs6){
if((typeof data1 == "number") && (isFinite(data1))){
if(data1 > 32767 || isNaN(data1)){
const err5 = {instancePath:instancePath+"/seq",schemaPath:"#/oneOf/0/properties/seq/maximum",keyword:"maximum",params:{comparison: "<=", limit: 32767}};
if(vErrors === null){
vErrors = [err5];
}
else {
vErrors.push(err5);
}
errors++;
}
else {
if(data1 < 0 || isNaN(data1)){
const err6 = {instancePath:instancePath+"/seq",schemaPath:"#/oneOf/0/properties/seq/minimum",keyword:"minimum",params:{comparison: ">=", limit: 0}};
if(vErrors === null){
vErrors = [err6];
}
else {
vErrors.push(err6);
}
errors++;
}
}
}
}
var valid1 = _errs6 === errors;
}
else {
var valid1 = true;
}
if(valid1){
if(data.event !== undefined){
const _errs8 = errors;
if("message.delta" !== data.event){
const err7 = {instancePath:instancePath+"/event",schemaPath:"#/oneOf/0/properties/event/const",keyword:"const",params:{allowedValue: "message.delta"}};
if(vErrors === null){
vErrors = [err7];
}
else {
vErrors.push(err7);
}
errors++;
}
var valid1 = _errs8 === errors;
}
else {
var valid1 = true;
}
}
}
}
}
}
else {
const err8 = {instancePath,schemaPath:"#/oneOf/0/type",keyword:"type",params:{type: "object"}};
if(vErrors === null){
vErrors = [err8];
}
else {
vErrors.push(err8);
}
errors++;
}
}
var _valid0 = _errs1 === errors;
if(_valid0){
valid0 = true;
passing0 = 0;
var props0 = true;
}
const _errs9 = errors;
if(errors === _errs9){
if(data && typeof data == "object" && !Array.isArray(data)){
let missing1;
if((((((data.run_id === undefined) && (missing1 = "run_id")) || ((data.seq === undefined) && (missing1 = "seq"))) || ((data.event === undefined) && (missing1 = "event"))) || ((data.tool_call_id === undefined) && (missing1 = "tool_call_id"))) || ((data.tool === undefined) && (missing1 = "tool"))){
const err9 = {instancePath,schemaPath:"#/oneOf/1/required",keyword:"required",params:{missingProperty: missing1}};
if(vErrors === null){
vErrors = [err9];
}
else {
vErrors.push(err9);
}
errors++;
}
else {
const _errs11 = errors;
for(const key1 in data){
if(!(((((key1 === "run_id") || (key1 === "seq")) || (key1 === "event")) || (key1 === "tool_call_id")) || (key1 === "tool"))){
const err10 = {instancePath,schemaPath:"#/oneOf/1/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key1}};
if(vErrors === null){
vErrors = [err10];
}
else {
vErrors.push(err10);
}
errors++;
break;
}
}
if(_errs11 === errors){
if(data.run_id !== undefined){
let data3 = data.run_id;
const _errs12 = errors;
if(errors === _errs12){
if(typeof data3 === "string"){
if(!pattern4.test(data3)){
const err11 = {instancePath:instancePath+"/run_id",schemaPath:"#/oneOf/1/properties/run_id/pattern",keyword:"pattern",params:{pattern: "^run_[0-9a-f]{32}$"}};
if(vErrors === null){
vErrors = [err11];
}
else {
vErrors.push(err11);
}
errors++;
}
}
else {
const err12 = {instancePath:instancePath+"/run_id",schemaPath:"#/oneOf/1/properties/run_id/type",keyword:"type",params:{type: "string"}};
if(vErrors === null){
vErrors = [err12];
}
else {
vErrors.push(err12);
}
errors++;
}
}
var valid2 = _errs12 === errors;
}
else {
var valid2 = true;
}
if(valid2){
if(data.seq !== undefined){
let data4 = data.seq;
const _errs14 = errors;
if(!(((typeof data4 == "number") && (!(data4 % 1) && !isNaN(data4))) && (isFinite(data4)))){
const err13 = {instancePath:instancePath+"/seq",schemaPath:"#/oneOf/1/properties/seq/type",keyword:"type",params:{type: "integer"}};
if(vErrors === null){
vErrors = [err13];
}
else {
vErrors.push(err13);
}
errors++;
}
if(errors === _errs14){
if((typeof data4 == "number") && (isFinite(data4))){
if(data4 > 32767 || isNaN(data4)){
const err14 = {instancePath:instancePath+"/seq",schemaPath:"#/oneOf/1/properties/seq/maximum",keyword:"maximum",params:{comparison: "<=", limit: 32767}};
if(vErrors === null){
vErrors = [err14];
}
else {
vErrors.push(err14);
}
errors++;
}
else {
if(data4 < 0 || isNaN(data4)){
const err15 = {instancePath:instancePath+"/seq",schemaPath:"#/oneOf/1/properties/seq/minimum",keyword:"minimum",params:{comparison: ">=", limit: 0}};
if(vErrors === null){
vErrors = [err15];
}
else {
vErrors.push(err15);
}
errors++;
}
}
}
}
var valid2 = _errs14 === errors;
}
else {
var valid2 = true;
}
if(valid2){
if(data.event !== undefined){
const _errs16 = errors;
if("tool.started" !== data.event){
const err16 = {instancePath:instancePath+"/event",schemaPath:"#/oneOf/1/properties/event/const",keyword:"const",params:{allowedValue: "tool.started"}};
if(vErrors === null){
vErrors = [err16];
}
else {
vErrors.push(err16);
}
errors++;
}
var valid2 = _errs16 === errors;
}
else {
var valid2 = true;
}
if(valid2){
if(data.tool_call_id !== undefined){
let data6 = data.tool_call_id;
const _errs17 = errors;
if(errors === _errs17){
if(typeof data6 === "string"){
if(func1(data6) > 256){
const err17 = {instancePath:instancePath+"/tool_call_id",schemaPath:"#/oneOf/1/properties/tool_call_id/maxLength",keyword:"maxLength",params:{limit: 256}};
if(vErrors === null){
vErrors = [err17];
}
else {
vErrors.push(err17);
}
errors++;
}
else {
if(func1(data6) < 1){
const err18 = {instancePath:instancePath+"/tool_call_id",schemaPath:"#/oneOf/1/properties/tool_call_id/minLength",keyword:"minLength",params:{limit: 1}};
if(vErrors === null){
vErrors = [err18];
}
else {
vErrors.push(err18);
}
errors++;
}
else {
if(!pattern6.test(data6)){
const err19 = {instancePath:instancePath+"/tool_call_id",schemaPath:"#/oneOf/1/properties/tool_call_id/pattern",keyword:"pattern",params:{pattern: "^[^\\u0000-\\u001f\\u007f-\\u009f]+$"}};
if(vErrors === null){
vErrors = [err19];
}
else {
vErrors.push(err19);
}
errors++;
}
}
}
}
else {
const err20 = {instancePath:instancePath+"/tool_call_id",schemaPath:"#/oneOf/1/properties/tool_call_id/type",keyword:"type",params:{type: "string"}};
if(vErrors === null){
vErrors = [err20];
}
else {
vErrors.push(err20);
}
errors++;
}
}
var valid2 = _errs17 === errors;
}
else {
var valid2 = true;
}
if(valid2){
if(data.tool !== undefined){
let data7 = data.tool;
const _errs19 = errors;
if(errors === _errs19){
if(typeof data7 === "string"){
if(!pattern7.test(data7)){
const err21 = {instancePath:instancePath+"/tool",schemaPath:"#/oneOf/1/properties/tool/pattern",keyword:"pattern",params:{pattern: "^[A-Za-z0-9_.:-]{1,128}$"}};
if(vErrors === null){
vErrors = [err21];
}
else {
vErrors.push(err21);
}
errors++;
}
}
else {
const err22 = {instancePath:instancePath+"/tool",schemaPath:"#/oneOf/1/properties/tool/type",keyword:"type",params:{type: "string"}};
if(vErrors === null){
vErrors = [err22];
}
else {
vErrors.push(err22);
}
errors++;
}
}
var valid2 = _errs19 === errors;
}
else {
var valid2 = true;
}
}
}
}
}
}
}
}
else {
const err23 = {instancePath,schemaPath:"#/oneOf/1/type",keyword:"type",params:{type: "object"}};
if(vErrors === null){
vErrors = [err23];
}
else {
vErrors.push(err23);
}
errors++;
}
}
var _valid0 = _errs9 === errors;
if(_valid0 && valid0){
valid0 = false;
passing0 = [passing0, 1];
}
else {
if(_valid0){
valid0 = true;
passing0 = 1;
if(props0 !== true){
props0 = true;
}
}
const _errs21 = errors;
if(errors === _errs21){
if(data && typeof data == "object" && !Array.isArray(data)){
let missing2;
if(((((((data.run_id === undefined) && (missing2 = "run_id")) || ((data.seq === undefined) && (missing2 = "seq"))) || ((data.event === undefined) && (missing2 = "event"))) || ((data.tool_call_id === undefined) && (missing2 = "tool_call_id"))) || ((data.error === undefined) && (missing2 = "error"))) || ((data.duration === undefined) && (missing2 = "duration"))){
const err24 = {instancePath,schemaPath:"#/oneOf/2/required",keyword:"required",params:{missingProperty: missing2}};
if(vErrors === null){
vErrors = [err24];
}
else {
vErrors.push(err24);
}
errors++;
}
else {
const _errs23 = errors;
for(const key2 in data){
if(!(((((((key2 === "run_id") || (key2 === "seq")) || (key2 === "event")) || (key2 === "tool_call_id")) || (key2 === "tool")) || (key2 === "error")) || (key2 === "duration"))){
const err25 = {instancePath,schemaPath:"#/oneOf/2/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key2}};
if(vErrors === null){
vErrors = [err25];
}
else {
vErrors.push(err25);
}
errors++;
break;
}
}
if(_errs23 === errors){
if(data.run_id !== undefined){
let data8 = data.run_id;
const _errs24 = errors;
if(errors === _errs24){
if(typeof data8 === "string"){
if(!pattern4.test(data8)){
const err26 = {instancePath:instancePath+"/run_id",schemaPath:"#/oneOf/2/properties/run_id/pattern",keyword:"pattern",params:{pattern: "^run_[0-9a-f]{32}$"}};
if(vErrors === null){
vErrors = [err26];
}
else {
vErrors.push(err26);
}
errors++;
}
}
else {
const err27 = {instancePath:instancePath+"/run_id",schemaPath:"#/oneOf/2/properties/run_id/type",keyword:"type",params:{type: "string"}};
if(vErrors === null){
vErrors = [err27];
}
else {
vErrors.push(err27);
}
errors++;
}
}
var valid3 = _errs24 === errors;
}
else {
var valid3 = true;
}
if(valid3){
if(data.seq !== undefined){
let data9 = data.seq;
const _errs26 = errors;
if(!(((typeof data9 == "number") && (!(data9 % 1) && !isNaN(data9))) && (isFinite(data9)))){
const err28 = {instancePath:instancePath+"/seq",schemaPath:"#/oneOf/2/properties/seq/type",keyword:"type",params:{type: "integer"}};
if(vErrors === null){
vErrors = [err28];
}
else {
vErrors.push(err28);
}
errors++;
}
if(errors === _errs26){
if((typeof data9 == "number") && (isFinite(data9))){
if(data9 > 32767 || isNaN(data9)){
const err29 = {instancePath:instancePath+"/seq",schemaPath:"#/oneOf/2/properties/seq/maximum",keyword:"maximum",params:{comparison: "<=", limit: 32767}};
if(vErrors === null){
vErrors = [err29];
}
else {
vErrors.push(err29);
}
errors++;
}
else {
if(data9 < 0 || isNaN(data9)){
const err30 = {instancePath:instancePath+"/seq",schemaPath:"#/oneOf/2/properties/seq/minimum",keyword:"minimum",params:{comparison: ">=", limit: 0}};
if(vErrors === null){
vErrors = [err30];
}
else {
vErrors.push(err30);
}
errors++;
}
}
}
}
var valid3 = _errs26 === errors;
}
else {
var valid3 = true;
}
if(valid3){
if(data.event !== undefined){
const _errs28 = errors;
if("tool.completed" !== data.event){
const err31 = {instancePath:instancePath+"/event",schemaPath:"#/oneOf/2/properties/event/const",keyword:"const",params:{allowedValue: "tool.completed"}};
if(vErrors === null){
vErrors = [err31];
}
else {
vErrors.push(err31);
}
errors++;
}
var valid3 = _errs28 === errors;
}
else {
var valid3 = true;
}
if(valid3){
if(data.tool_call_id !== undefined){
let data11 = data.tool_call_id;
const _errs29 = errors;
if(errors === _errs29){
if(typeof data11 === "string"){
if(func1(data11) > 256){
const err32 = {instancePath:instancePath+"/tool_call_id",schemaPath:"#/oneOf/2/properties/tool_call_id/maxLength",keyword:"maxLength",params:{limit: 256}};
if(vErrors === null){
vErrors = [err32];
}
else {
vErrors.push(err32);
}
errors++;
}
else {
if(func1(data11) < 1){
const err33 = {instancePath:instancePath+"/tool_call_id",schemaPath:"#/oneOf/2/properties/tool_call_id/minLength",keyword:"minLength",params:{limit: 1}};
if(vErrors === null){
vErrors = [err33];
}
else {
vErrors.push(err33);
}
errors++;
}
else {
if(!pattern6.test(data11)){
const err34 = {instancePath:instancePath+"/tool_call_id",schemaPath:"#/oneOf/2/properties/tool_call_id/pattern",keyword:"pattern",params:{pattern: "^[^\\u0000-\\u001f\\u007f-\\u009f]+$"}};
if(vErrors === null){
vErrors = [err34];
}
else {
vErrors.push(err34);
}
errors++;
}
}
}
}
else {
const err35 = {instancePath:instancePath+"/tool_call_id",schemaPath:"#/oneOf/2/properties/tool_call_id/type",keyword:"type",params:{type: "string"}};
if(vErrors === null){
vErrors = [err35];
}
else {
vErrors.push(err35);
}
errors++;
}
}
var valid3 = _errs29 === errors;
}
else {
var valid3 = true;
}
if(valid3){
if(data.tool !== undefined){
let data12 = data.tool;
const _errs31 = errors;
if(errors === _errs31){
if(typeof data12 === "string"){
if(!pattern7.test(data12)){
const err36 = {instancePath:instancePath+"/tool",schemaPath:"#/oneOf/2/properties/tool/pattern",keyword:"pattern",params:{pattern: "^[A-Za-z0-9_.:-]{1,128}$"}};
if(vErrors === null){
vErrors = [err36];
}
else {
vErrors.push(err36);
}
errors++;
}
}
else {
const err37 = {instancePath:instancePath+"/tool",schemaPath:"#/oneOf/2/properties/tool/type",keyword:"type",params:{type: "string"}};
if(vErrors === null){
vErrors = [err37];
}
else {
vErrors.push(err37);
}
errors++;
}
}
var valid3 = _errs31 === errors;
}
else {
var valid3 = true;
}
if(valid3){
if(data.error !== undefined){
const _errs33 = errors;
if(typeof data.error !== "boolean"){
const err38 = {instancePath:instancePath+"/error",schemaPath:"#/oneOf/2/properties/error/type",keyword:"type",params:{type: "boolean"}};
if(vErrors === null){
vErrors = [err38];
}
else {
vErrors.push(err38);
}
errors++;
}
var valid3 = _errs33 === errors;
}
else {
var valid3 = true;
}
if(valid3){
if(data.duration !== undefined){
let data14 = data.duration;
const _errs35 = errors;
if(errors === _errs35){
if((typeof data14 == "number") && (isFinite(data14))){
if(data14 > 604800 || isNaN(data14)){
const err39 = {instancePath:instancePath+"/duration",schemaPath:"#/oneOf/2/properties/duration/maximum",keyword:"maximum",params:{comparison: "<=", limit: 604800}};
if(vErrors === null){
vErrors = [err39];
}
else {
vErrors.push(err39);
}
errors++;
}
else {
if(data14 < 0 || isNaN(data14)){
const err40 = {instancePath:instancePath+"/duration",schemaPath:"#/oneOf/2/properties/duration/minimum",keyword:"minimum",params:{comparison: ">=", limit: 0}};
if(vErrors === null){
vErrors = [err40];
}
else {
vErrors.push(err40);
}
errors++;
}
}
}
else {
const err41 = {instancePath:instancePath+"/duration",schemaPath:"#/oneOf/2/properties/duration/type",keyword:"type",params:{type: "number"}};
if(vErrors === null){
vErrors = [err41];
}
else {
vErrors.push(err41);
}
errors++;
}
}
var valid3 = _errs35 === errors;
}
else {
var valid3 = true;
}
}
}
}
}
}
}
}
}
}
else {
const err42 = {instancePath,schemaPath:"#/oneOf/2/type",keyword:"type",params:{type: "object"}};
if(vErrors === null){
vErrors = [err42];
}
else {
vErrors.push(err42);
}
errors++;
}
}
var _valid0 = _errs21 === errors;
if(_valid0 && valid0){
valid0 = false;
passing0 = [passing0, 2];
}
else {
if(_valid0){
valid0 = true;
passing0 = 2;
if(props0 !== true){
props0 = true;
}
}
const _errs37 = errors;
if(errors === _errs37){
if(data && typeof data == "object" && !Array.isArray(data)){
let missing3;
if(((((data.run_id === undefined) && (missing3 = "run_id")) || ((data.seq === undefined) && (missing3 = "seq"))) || ((data.event === undefined) && (missing3 = "event"))) || ((data.subagent_id === undefined) && (missing3 = "subagent_id"))){
const err43 = {instancePath,schemaPath:"#/oneOf/3/required",keyword:"required",params:{missingProperty: missing3}};
if(vErrors === null){
vErrors = [err43];
}
else {
vErrors.push(err43);
}
errors++;
}
else {
const _errs39 = errors;
for(const key3 in data){
if(!((((key3 === "run_id") || (key3 === "seq")) || (key3 === "event")) || (key3 === "subagent_id"))){
const err44 = {instancePath,schemaPath:"#/oneOf/3/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key3}};
if(vErrors === null){
vErrors = [err44];
}
else {
vErrors.push(err44);
}
errors++;
break;
}
}
if(_errs39 === errors){
if(data.run_id !== undefined){
let data15 = data.run_id;
const _errs40 = errors;
if(errors === _errs40){
if(typeof data15 === "string"){
if(!pattern4.test(data15)){
const err45 = {instancePath:instancePath+"/run_id",schemaPath:"#/oneOf/3/properties/run_id/pattern",keyword:"pattern",params:{pattern: "^run_[0-9a-f]{32}$"}};
if(vErrors === null){
vErrors = [err45];
}
else {
vErrors.push(err45);
}
errors++;
}
}
else {
const err46 = {instancePath:instancePath+"/run_id",schemaPath:"#/oneOf/3/properties/run_id/type",keyword:"type",params:{type: "string"}};
if(vErrors === null){
vErrors = [err46];
}
else {
vErrors.push(err46);
}
errors++;
}
}
var valid4 = _errs40 === errors;
}
else {
var valid4 = true;
}
if(valid4){
if(data.seq !== undefined){
let data16 = data.seq;
const _errs42 = errors;
if(!(((typeof data16 == "number") && (!(data16 % 1) && !isNaN(data16))) && (isFinite(data16)))){
const err47 = {instancePath:instancePath+"/seq",schemaPath:"#/oneOf/3/properties/seq/type",keyword:"type",params:{type: "integer"}};
if(vErrors === null){
vErrors = [err47];
}
else {
vErrors.push(err47);
}
errors++;
}
if(errors === _errs42){
if((typeof data16 == "number") && (isFinite(data16))){
if(data16 > 32767 || isNaN(data16)){
const err48 = {instancePath:instancePath+"/seq",schemaPath:"#/oneOf/3/properties/seq/maximum",keyword:"maximum",params:{comparison: "<=", limit: 32767}};
if(vErrors === null){
vErrors = [err48];
}
else {
vErrors.push(err48);
}
errors++;
}
else {
if(data16 < 0 || isNaN(data16)){
const err49 = {instancePath:instancePath+"/seq",schemaPath:"#/oneOf/3/properties/seq/minimum",keyword:"minimum",params:{comparison: ">=", limit: 0}};
if(vErrors === null){
vErrors = [err49];
}
else {
vErrors.push(err49);
}
errors++;
}
}
}
}
var valid4 = _errs42 === errors;
}
else {
var valid4 = true;
}
if(valid4){
if(data.event !== undefined){
const _errs44 = errors;
if("subagent.start" !== data.event){
const err50 = {instancePath:instancePath+"/event",schemaPath:"#/oneOf/3/properties/event/const",keyword:"const",params:{allowedValue: "subagent.start"}};
if(vErrors === null){
vErrors = [err50];
}
else {
vErrors.push(err50);
}
errors++;
}
var valid4 = _errs44 === errors;
}
else {
var valid4 = true;
}
if(valid4){
if(data.subagent_id !== undefined){
let data18 = data.subagent_id;
const _errs45 = errors;
if(errors === _errs45){
if(typeof data18 === "string"){
if(!pattern7.test(data18)){
const err51 = {instancePath:instancePath+"/subagent_id",schemaPath:"#/oneOf/3/properties/subagent_id/pattern",keyword:"pattern",params:{pattern: "^[A-Za-z0-9_.:-]{1,128}$"}};
if(vErrors === null){
vErrors = [err51];
}
else {
vErrors.push(err51);
}
errors++;
}
}
else {
const err52 = {instancePath:instancePath+"/subagent_id",schemaPath:"#/oneOf/3/properties/subagent_id/type",keyword:"type",params:{type: "string"}};
if(vErrors === null){
vErrors = [err52];
}
else {
vErrors.push(err52);
}
errors++;
}
}
var valid4 = _errs45 === errors;
}
else {
var valid4 = true;
}
}
}
}
}
}
}
else {
const err53 = {instancePath,schemaPath:"#/oneOf/3/type",keyword:"type",params:{type: "object"}};
if(vErrors === null){
vErrors = [err53];
}
else {
vErrors.push(err53);
}
errors++;
}
}
var _valid0 = _errs37 === errors;
if(_valid0 && valid0){
valid0 = false;
passing0 = [passing0, 3];
}
else {
if(_valid0){
valid0 = true;
passing0 = 3;
if(props0 !== true){
props0 = true;
}
}
const _errs47 = errors;
if(errors === _errs47){
if(data && typeof data == "object" && !Array.isArray(data)){
let missing4;
if(((((data.run_id === undefined) && (missing4 = "run_id")) || ((data.seq === undefined) && (missing4 = "seq"))) || ((data.event === undefined) && (missing4 = "event"))) || ((data.subagent_id === undefined) && (missing4 = "subagent_id"))){
const err54 = {instancePath,schemaPath:"#/oneOf/4/required",keyword:"required",params:{missingProperty: missing4}};
if(vErrors === null){
vErrors = [err54];
}
else {
vErrors.push(err54);
}
errors++;
}
else {
const _errs49 = errors;
for(const key4 in data){
if(!(((((key4 === "run_id") || (key4 === "seq")) || (key4 === "event")) || (key4 === "subagent_id")) || (key4 === "status"))){
const err55 = {instancePath,schemaPath:"#/oneOf/4/additionalProperties",keyword:"additionalProperties",params:{additionalProperty: key4}};
if(vErrors === null){
vErrors = [err55];
}
else {
vErrors.push(err55);
}
errors++;
break;
}
}
if(_errs49 === errors){
if(data.run_id !== undefined){
let data19 = data.run_id;
const _errs50 = errors;
if(errors === _errs50){
if(typeof data19 === "string"){
if(!pattern4.test(data19)){
const err56 = {instancePath:instancePath+"/run_id",schemaPath:"#/oneOf/4/properties/run_id/pattern",keyword:"pattern",params:{pattern: "^run_[0-9a-f]{32}$"}};
if(vErrors === null){
vErrors = [err56];
}
else {
vErrors.push(err56);
}
errors++;
}
}
else {
const err57 = {instancePath:instancePath+"/run_id",schemaPath:"#/oneOf/4/properties/run_id/type",keyword:"type",params:{type: "string"}};
if(vErrors === null){
vErrors = [err57];
}
else {
vErrors.push(err57);
}
errors++;
}
}
var valid5 = _errs50 === errors;
}
else {
var valid5 = true;
}
if(valid5){
if(data.seq !== undefined){
let data20 = data.seq;
const _errs52 = errors;
if(!(((typeof data20 == "number") && (!(data20 % 1) && !isNaN(data20))) && (isFinite(data20)))){
const err58 = {instancePath:instancePath+"/seq",schemaPath:"#/oneOf/4/properties/seq/type",keyword:"type",params:{type: "integer"}};
if(vErrors === null){
vErrors = [err58];
}
else {
vErrors.push(err58);
}
errors++;
}
if(errors === _errs52){
if((typeof data20 == "number") && (isFinite(data20))){
if(data20 > 32767 || isNaN(data20)){
const err59 = {instancePath:instancePath+"/seq",schemaPath:"#/oneOf/4/properties/seq/maximum",keyword:"maximum",params:{comparison: "<=", limit: 32767}};
if(vErrors === null){
vErrors = [err59];
}
else {
vErrors.push(err59);
}
errors++;
}
else {
if(data20 < 0 || isNaN(data20)){
const err60 = {instancePath:instancePath+"/seq",schemaPath:"#/oneOf/4/properties/seq/minimum",keyword:"minimum",params:{comparison: ">=", limit: 0}};
if(vErrors === null){
vErrors = [err60];
}
else {
vErrors.push(err60);
}
errors++;
}
}
}
}
var valid5 = _errs52 === errors;
}
else {
var valid5 = true;
}
if(valid5){
if(data.event !== undefined){
const _errs54 = errors;
if("subagent.complete" !== data.event){
const err61 = {instancePath:instancePath+"/event",schemaPath:"#/oneOf/4/properties/event/const",keyword:"const",params:{allowedValue: "subagent.complete"}};
if(vErrors === null){
vErrors = [err61];
}
else {
vErrors.push(err61);
}
errors++;
}
var valid5 = _errs54 === errors;
}
else {
var valid5 = true;
}
if(valid5){
if(data.subagent_id !== undefined){
let data22 = data.subagent_id;
const _errs55 = errors;
if(errors === _errs55){
if(typeof data22 === "string"){
if(!pattern7.test(data22)){
const err62 = {instancePath:instancePath+"/subagent_id",schemaPath:"#/oneOf/4/properties/subagent_id/pattern",keyword:"pattern",params:{pattern: "^[A-Za-z0-9_.:-]{1,128}$"}};
if(vErrors === null){
vErrors = [err62];
}
else {
vErrors.push(err62);
}
errors++;
}
}
else {
const err63 = {instancePath:instancePath+"/subagent_id",schemaPath:"#/oneOf/4/properties/subagent_id/type",keyword:"type",params:{type: "string"}};
if(vErrors === null){
vErrors = [err63];
}
else {
vErrors.push(err63);
}
errors++;
}
}
var valid5 = _errs55 === errors;
}
else {
var valid5 = true;
}
if(valid5){
if(data.status !== undefined){
let data23 = data.status;
const _errs57 = errors;
if(!((((((data23 === "completed") || (data23 === "failed")) || (data23 === "error")) || (data23 === "timeout")) || (data23 === "cancelled")) || (data23 === "unknown"))){
const err64 = {instancePath:instancePath+"/status",schemaPath:"#/oneOf/4/properties/status/enum",keyword:"enum",params:{allowedValues: schema31.oneOf[4].properties.status.enum}};
if(vErrors === null){
vErrors = [err64];
}
else {
vErrors.push(err64);
}
errors++;
}
var valid5 = _errs57 === errors;
}
else {
var valid5 = true;
}
}
}
}
}
}
}
}
else {
const err65 = {instancePath,schemaPath:"#/oneOf/4/type",keyword:"type",params:{type: "object"}};
if(vErrors === null){
vErrors = [err65];
}
else {
vErrors.push(err65);
}
errors++;
}
}
var _valid0 = _errs47 === errors;
if(_valid0 && valid0){
valid0 = false;
passing0 = [passing0, 4];
}
else {
if(_valid0){
valid0 = true;
passing0 = 4;
if(props0 !== true){
props0 = true;
}
}
}
}
}
}
if(!valid0){
const err66 = {instancePath,schemaPath:"#/oneOf",keyword:"oneOf",params:{passingSchemas: passing0}};
if(vErrors === null){
vErrors = [err66];
}
else {
vErrors.push(err66);
}
errors++;
validate20.errors = vErrors;
return false;
}
else {
errors = _errs0;
if(vErrors !== null){
if(_errs0){
vErrors.length = _errs0;
}
else {
vErrors = null;
}
}
}
validate20.errors = vErrors;
evaluated0.props = props0;
return errors === 0;
}
validate20.evaluated = {"dynamicProps":true,"dynamicItems":false};
