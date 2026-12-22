"""add rate_limit_buckets table

Revision ID: c3e7a19d4b52
Revises: b8d4f0a2c913
Create Date: 2026-12-22 22:05:00.000000

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


# revision identifiers, used by Alembic.
revision: str = 'c3e7a19d4b52'
down_revision: Union[str, None] = 'b8d4f0a2c913'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.create_table(
        'rate_limit_buckets',
        sa.Column('tenant_id', sa.Uuid(), nullable=False),
        sa.Column('window_start', sa.DateTime(timezone=True), nullable=False),
        sa.Column('request_count', sa.Integer(), nullable=False),
        sa.ForeignKeyConstraint(['tenant_id'], ['tenants.id'], ondelete='CASCADE'),
        sa.PrimaryKeyConstraint('tenant_id', 'window_start'),
    )


def downgrade() -> None:
    op.drop_table('rate_limit_buckets')
