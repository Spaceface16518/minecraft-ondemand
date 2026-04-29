# version 1.2.0
# docker pull doctorray/minecraft-ecsfargate-watchdog

FROM amazon/aws-cli

RUN yum install -y jq python3 && \
    yum clean all

COPY ./watchdog.sh /watchdog/watchdog.sh
COPY ./rcon.py /watchdog/rcon.py

RUN chmod +x /watchdog/watchdog.sh /watchdog/rcon.py

ENTRYPOINT ["/watchdog/watchdog.sh"]
