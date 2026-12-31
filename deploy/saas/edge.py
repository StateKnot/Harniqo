#!/usr/bin/env python3
"""Generate a dedicated Nginx configuration for the SaaS API edge."""
import argparse
from ipaddress import IPv4Address, IPv4Network
import json
from pathlib import Path
import re
from uuid import UUID


def require(value):
    if not value:
        raise ValueError('invalid or overlapping SaaS edge configuration')


def hostname(value):
    label = r'[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?'
    require(len(value)<=253 and re.fullmatch(label+r'(?:\.'+label+r')+',value)
            and not value.split('.')[-1].isdigit())
    return value


def render(plan):
    require(set(plan)=={'httpPort','httpsPort','organizations'})
    http,https=plan['httpPort'],plan['httpsPort']
    def port(p):
        return type(p) is int and 10000<=p<=10100 and p!=10023
    require(port(http) and port(https) and http!=https)
    require(isinstance(plan['organizations'],list) and plan['organizations'])
    output=[f"""# Standalone edge. Do not inherit client-supplied proxy identities.
server_tokens off;
access_log off;
limit_req_status 429;
limit_conn_status 429;
client_max_body_size 64m;
client_header_timeout 10s;
client_body_timeout 30s;
send_timeout 30s;
keepalive_timeout 10s;
ssl_protocols TLSv1.2 TLSv1.3;
server {{
    listen {http} default_server;
    listen {https} ssl default_server;
    ssl_reject_handshake on;
    return 421;
}}"""]
    names=set()
    endpoints=set()
    owners={}
    for org in plan['organizations']:
        require(set(org)=={'organizationId','host','apiName','replicas','requestsPerSecond','ipRequestsPerSecond',
                           'connections','ipConnections'})
        key=org['organizationId']
        host,api=hostname(org['host']),hostname(org['apiName'])
        require(str(UUID(key))==key and len({key,host,api})==3 and names.isdisjoint([key,host,api]))
        names.update([key,host,api])
        name='org_'+UUID(key).hex
        root='/etc/harniqo-edge/'+key
        r,ip,c,ic=(org[k] for k in ('requestsPerSecond','ipRequestsPerSecond','connections','ipConnections'))
        require(all(type(v) is int for v in (r,ip,c,ic)) and 1<=ip<=r<=10000 and 1<=ic<=c<=65535)
        replicas=org['replicas']
        require(isinstance(replicas,list) and 2<=len(replicas)<=64)
        domains=set()
        addresses=set()
        servers=[]
        for target in replicas:
            require(set(target)=={'address','port','failureDomain'} and port(target['port']))
            address=IPv4Address(target['address'])
            domain=target['failureDomain']
            require(str(address)==target['address'] and address not in addresses and
                    any(address in IPv4Network(net) for net in ('10.0.0.0/8','172.16.0.0/12','192.168.0.0/16')))
            require(re.fullmatch('[a-z0-9-]{1,63}',domain) and owners.setdefault(address,domain)==domain)
            pair=(address,target['port'])
            require(pair not in endpoints)
            endpoints.add(pair)
            addresses.add(address)
            domains.add(domain)
            servers.append(f"    server {address}:{target['port']} max_fails=2 fail_timeout=10s;")
        require(len(domains)>=2)
        output.append(f"""upstream {name} {{
    zone {name}_pool 128k;
    least_conn;
{chr(10).join(servers)}
    keepalive 16;
}}
limit_req_zone $server_name zone={name}_rate:1m rate={r}r/s;
limit_req_zone $binary_remote_addr zone={name}_ip_rate:1m rate={ip}r/s;
limit_conn_zone $server_name zone={name}_conn:1m;
limit_conn_zone $binary_remote_addr zone={name}_ip_conn:1m;""")
        for public in (True,False):
            listener=f'listen {http};' if public else f"""listen {https} ssl;
    ssl_certificate {root}/edge.pem;
    ssl_certificate_key {root}/edge.key;
    if ($ssl_server_name != {host}) {{ return 421; }}"""
            route=f"""location = /v1/auth/discovery {{
        if ($request_method != GET) {{ return 405; }}
        proxy_pass_request_headers off;
        proxy_pass_request_body off;
        proxy_set_header Content-Length "";
        proxy_set_header Connection "";
        proxy_set_header Host {api};
        proxy_pass https://{name}/v1/auth/discovery;
    }}
    location / {{ return 404; }}""" if public else f"""location / {{
        proxy_set_header Host {api};
        proxy_set_header Connection "";
        proxy_set_header Forwarded "";
        proxy_set_header X-Forwarded-For "";
        proxy_set_header X-Forwarded-Host "";
        proxy_set_header X-Forwarded-Proto "";
        proxy_pass https://{name};
    }}"""
            output.append(f"""server {{
    {listener}
    server_name {host};
    if ($host != {host}) {{ return 421; }}
    limit_req zone={name}_rate burst={r} nodelay;
    limit_req zone={name}_ip_rate burst={ip} nodelay;
    limit_conn {name}_conn {c};
    limit_conn {name}_ip_conn {ic};
    proxy_ssl_server_name on;
    proxy_ssl_name {api};
    proxy_ssl_verify on;
    proxy_ssl_verify_depth 4;
    proxy_ssl_trusted_certificate {root}/api-ca.pem;
    proxy_http_version 1.1;
    proxy_connect_timeout 3s;
    proxy_read_timeout 135s;
    proxy_send_timeout 135s;
    proxy_buffering off;
    proxy_request_buffering off;
    proxy_next_upstream error timeout;
    proxy_next_upstream_tries 2;
    {route}
}}""")
    return ("user nginx;\nworker_processes auto;\nerror_log stderr crit;\n"
            "events { worker_connections 4096; }\nhttp {\n"
            +'\n\n'.join(output)+'\n}\n')


if __name__=='__main__':
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('plan',type=Path)
    try:
        print(render(json.loads(parser.parse_args().plan.read_text())),end='')
    except (ValueError,KeyError,TypeError,OSError):
        parser.error('check organization, addresses, separate failure domains and limits')
