FROM docker/sandbox-templates:claude-code

# Add entrypoint that writes credentials from env var before running claude
COPY entrypoint.sh /entrypoint.sh
USER root
RUN chmod +x /entrypoint.sh
USER agent

ENTRYPOINT ["/entrypoint.sh"]
