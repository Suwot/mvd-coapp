FROM oraclelinux:7 AS x64
ENV PATH=/opt/rh/devtoolset-10/root/usr/bin:$PATH
RUN yum install -y yum-utils oracle-softwarecollection-release-el7 && \
    yum-config-manager --enable ol7_software_collections && \
    yum install -y devtoolset-10-gcc-c++ devtoolset-10-binutils glibc-devel && yum clean all
ENTRYPOINT ["/opt/rh/devtoolset-10/root/usr/bin/g++"]

FROM debian:10 AS arm64
RUN printf '%s\n' 'deb http://archive.debian.org/debian buster main' \
    'deb http://archive.debian.org/debian-security buster/updates main' > /etc/apt/sources.list && \
    apt-get -o Acquire::Check-Valid-Until=false update && \
    apt-get install -y --no-install-recommends g++ libc6-dev && rm -rf /var/lib/apt/lists/*
ENTRYPOINT ["g++"]
