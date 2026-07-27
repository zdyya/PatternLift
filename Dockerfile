FROM aliyun-stg-registry-vpc.us-west-1.cr.aliyuncs.com/library/python:3.11
LABEL maintainer="zhangyiming@best-short.com"

WORKDIR /app

# 先装依赖再拷代码，改代码时这层缓存不失效
COPY requirements.txt /app/requirements.txt
RUN pip install --no-cache-dir -r requirements.txt

COPY . /app

# 可写数据目录（任务库/上传/产物）。容器内 $HOME 是只读语义的临时层，
# 必须显式指到挂载点，否则重启即丢，见 .ci/k8s.yaml 的说明。
ENV PL_HOME=/data
RUN mkdir -p /data

ENV PORT=8799
ENV PYTHONUNBUFFERED=1

EXPOSE 8799
CMD ["python", "server/serve.py"]
